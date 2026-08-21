import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  errorCodeSchema,
  type ErrorCode,
} from "@static-html-publishing/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";

import {
  classifyOperationalError,
  type OperationalErrorClassification,
} from "./error-classification.js";
import {
  createHttpOperationContext,
  type OperationContext,
  type OperationContextStore,
} from "./operation-context.js";
import {
  emptyMeasurements,
  sanitizeError,
  type Component,
  type OperationalEventName,
  type SafeDiagnosticCode,
  type OperationalHttpMethod,
  type StatusClass,
  type StructuredLogger,
} from "./structured-logger.js";
import {
  NOOP_METRICS,
  type MetricsObserver,
  type MetricsHttpOperation,
  type MetricsPlane,
} from "./metrics.js";

type RequestObservationState = {
  context: OperationContext;
  metricsOperation: MetricsHttpOperation;
  startMilliseconds: number;
  completionWritten: boolean;
  error: unknown;
  errorCode: ErrorCode | null;
  classification: OperationalErrorClassification | null;
  artifactResponseObserved: boolean;
};

export type HttpOperationRequest = {
  method: string | undefined;
  routeOptions: {
    url: string | undefined;
    config?: unknown;
  };
};

export interface RequestObserver {
  register(server: FastifyInstance): void;
  noteError(
    request: FastifyRequest,
    input: {
      error: unknown;
      errorCode: ErrorCode | null;
      statusCode: number;
      component?: Component;
    },
  ): void;
  writeFailure(
    request: FastifyRequest,
    input: {
      component: Component;
      event: OperationalEventName;
      diagnostic: SafeDiagnosticCode;
      retryable: boolean;
      error: unknown;
    },
  ): void;
  contextFor(request: FastifyRequest): OperationContext | null;
  observeArtifactBody(request: FastifyRequest, response: ServerResponse): void;
  observeBadUrl(request: IncomingMessage, response: ServerResponse): void;
}

export function createRequestObserver(options: {
  logger: StructuredLogger;
  contextStore: OperationContextStore;
  operationForRequest(request: HttpOperationRequest): MetricsHttpOperation;
  roots: { appRoot: string; dataDirectory?: string };
  nowMilliseconds?: () => number;
  plane?: MetricsPlane;
  metrics?: MetricsObserver;
}): RequestObserver {
  const states = new WeakMap<FastifyRequest, RequestObservationState>();
  const nowMilliseconds = options.nowMilliseconds ?? (() => performance.now());
  const plane = options.plane ?? "management";
  const metrics = options.metrics ?? NOOP_METRICS;

  const completeOnce = (
    request: FastifyRequest,
    statusCode: number | null,
    aborted: boolean,
  ): void => {
    const state = states.get(request);
    if (state === undefined || state.completionWritten) return;
    state.completionWritten = true;
    const effectiveStatus = statusCode ?? 500;
    const classification =
      state.classification ??
      classifyOperationalError({
        statusCode: effectiveStatus,
        errorCode: state.errorCode,
        error: state.error,
      });
    const outcome = aborted
      ? "failed"
      : effectiveStatus >= 500
        ? "failed"
        : effectiveStatus >= 400
          ? "rejected"
          : "succeeded";
    const method = supportedMethod(request.method);
    const status = statusCode === null ? null : statusClass(statusCode);
    const metricStatus = status ?? "5xx";
    const durationMilliseconds = Math.max(
      0,
      nowMilliseconds() - state.startMilliseconds,
    );
    if (method !== null) {
      metrics.httpCompleted({
        plane,
        operation: state.metricsOperation,
        method,
        statusClass: metricStatus,
        outcome,
        durationSeconds: durationMilliseconds / 1_000,
      });
      if (plane === "artifact" && (method === "GET" || method === "HEAD")) {
        metrics.artifactCompleted({
          method,
          outcome,
          durationSeconds: durationMilliseconds / 1_000,
        });
      }
    }
    options.logger.write({
      level: aborted ? "warn" : classification.level,
      component: classification.component,
      event: aborted ? "request.aborted" : "request.completed",
      diagnostic: aborted ? "REQUEST_ABORTED" : classification.diagnostic,
      retryable: aborted || classification.retryable,
      operation: state.context.operation,
      correlationId: state.context.correlationId,
      requestId: state.context.requestId,
      outcome,
      durationMs: durationMilliseconds,
      errorCode: state.errorCode,
      statusClass: status,
      method,
      siteId: null,
      deploymentId: null,
      error: sanitizeError(state.error, options.roots),
      measurements: emptyMeasurements(),
    });
  };

  return {
    register(server) {
      server.addHook("onRequest", (request, reply, done) => {
        const requestId = String(request.id);
        reply.header("x-request-id", requestId);
        const metricsOperation = options.operationForRequest(request);
        const context = createHttpOperationContext({
          operation: metricsOperation,
          requestId,
        });
        states.set(request, {
          context,
          metricsOperation,
          startMilliseconds: nowMilliseconds(),
          completionWritten: false,
          error: null,
          errorCode: null,
          classification: null,
          artifactResponseObserved: false,
        });
        const method = supportedMethod(request.method);
        if (method !== null) {
          metrics.httpStarted({ plane, operation: metricsOperation, method });
        }
        options.contextStore.run(context, done);
      });
      server.addHook("onError", async (request, _reply, error) => {
        const parsedCode =
          error instanceof Error
            ? errorCodeSchema.safeParse(
                (error as Error & { code?: unknown }).code,
              )
            : { success: false as const };
        this.noteError(request, {
          error,
          errorCode: parsedCode.success ? parsedCode.data : null,
          statusCode: 500,
        });
      });
      server.addHook("onResponse", async (request, reply) => {
        completeOnce(request, reply.statusCode, false);
      });
      server.addHook("onRequestAbort", async (request) => {
        completeOnce(request, null, true);
      });
    },
    noteError(request, input) {
      const state = states.get(request);
      if (state === undefined) return;
      state.error = input.error;
      state.errorCode = input.errorCode;
      state.classification = classifyOperationalError(input);
    },
    writeFailure(request, input) {
      const state = states.get(request);
      if (state === undefined) return;
      options.logger.write({
        level: "error",
        component: input.component,
        event: input.event,
        diagnostic: input.diagnostic,
        retryable: input.retryable,
        operation: state.context.operation,
        correlationId: state.context.correlationId,
        requestId: state.context.requestId,
        outcome: "failed",
        durationMs: null,
        errorCode: "INTERNAL_ERROR",
        statusClass: null,
        method: supportedMethod(request.method),
        siteId: null,
        deploymentId: null,
        error: sanitizeError(input.error, options.roots),
        measurements: emptyMeasurements(),
      });
    },
    contextFor(request) {
      return states.get(request)?.context ?? null;
    },
    observeArtifactBody(request, response) {
      const state = states.get(request);
      if (state === undefined || state.artifactResponseObserved) return;
      state.artifactResponseObserved = true;
      observeFlushedResponseBody(response, (bytes) => {
        metrics.artifactBytesServed("GET", bytes);
      });
    },
    observeBadUrl(request, response) {
      const method = supportedMethod(request.method ?? "");
      const operation = options.operationForRequest({
        method: request.method,
        routeOptions: { url: undefined },
      });
      const requestId = randomUUID();
      const context = createHttpOperationContext({ operation, requestId });
      const startedAt = nowMilliseconds();
      response.setHeader("X-Request-Id", requestId);
      if (method !== null) {
        metrics.httpStarted({ plane, operation, method });
      }
      let completed = false;
      const complete = (): void => {
        if (completed) return;
        completed = true;
        const durationMilliseconds = Math.max(0, nowMilliseconds() - startedAt);
        if (method !== null) {
          metrics.httpCompleted({
            plane,
            operation,
            method,
            statusClass: "4xx",
            outcome: "rejected",
            durationSeconds: durationMilliseconds / 1_000,
          });
          if (plane === "artifact" && (method === "GET" || method === "HEAD")) {
            metrics.artifactCompleted({
              method,
              outcome: "rejected",
              durationSeconds: durationMilliseconds / 1_000,
            });
          }
        }
        options.logger.write({
          level: "info",
          component: plane === "artifact" ? "artifact" : "http",
          event: "request.completed",
          diagnostic: "EXPECTED_DOMAIN_REJECTION",
          retryable: false,
          operation,
          correlationId: context.correlationId,
          requestId,
          outcome: "rejected",
          durationMs: durationMilliseconds,
          errorCode: "INVALID_INPUT",
          statusClass: "4xx",
          method,
          siteId: null,
          deploymentId: null,
          error: null,
          measurements: emptyMeasurements(),
        });
      };
      response.once("finish", complete);
      response.once("close", complete);
    },
  };
}

type ResponseCallback = (error?: Error | null) => void;
type ResponseChunk = string | Uint8Array;

export interface ResponseBodyByteOutput {
  write: ServerResponse["write"];
  end: ServerResponse["end"];
  once: ServerResponse["once"];
}

export function observeFlushedResponseBody(
  response: ResponseBodyByteOutput,
  onFlushed: (bytes: number) => void,
): void {
  const write = response.write.bind(response) as (
    chunk: ResponseChunk,
    encoding?: BufferEncoding,
    callback?: ResponseCallback,
  ) => boolean;
  const end = response.end.bind(response) as (
    chunk?: ResponseChunk,
    encoding?: BufferEncoding,
    callback?: ResponseCallback,
  ) => ServerResponse;
  let flushedBytes = 0;
  let completed = false;
  let completionRequested = false;
  let pendingCallbacks = 0;
  const tryComplete = (): void => {
    if (completed || !completionRequested || pendingCallbacks !== 0) return;
    completed = true;
    onFlushed(flushedBytes);
  };
  const requestCompletion = (): void => {
    completionRequested = true;
    tryComplete();
  };
  response.once("finish", requestCompletion);
  response.once("close", requestCompletion);

  response.write = ((
    chunk: ResponseChunk,
    encodingOrCallback?: BufferEncoding | ResponseCallback,
    callback?: ResponseCallback,
  ): boolean => {
    const encoding =
      typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
    const callerCallback =
      typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    const bytes = responseChunkBytes(chunk, encoding);
    let callbackSettled = false;
    pendingCallbacks += 1;
    try {
      return write(chunk, encoding, (error) => {
        if (callbackSettled) return;
        callbackSettled = true;
        if (error == null) flushedBytes += bytes;
        pendingCallbacks -= 1;
        tryComplete();
        callerCallback?.(error);
      });
    } catch (error: unknown) {
      pendingCallbacks -= 1;
      tryComplete();
      throw error;
    }
  }) as ServerResponse["write"];

  response.end = ((
    chunkOrCallback?: ResponseChunk | ResponseCallback,
    encodingOrCallback?: BufferEncoding | ResponseCallback,
    callback?: ResponseCallback,
  ): ServerResponse => {
    const chunk =
      typeof chunkOrCallback === "function" ? undefined : chunkOrCallback;
    const encoding =
      typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
    const callerCallback =
      typeof chunkOrCallback === "function"
        ? chunkOrCallback
        : typeof encodingOrCallback === "function"
          ? encodingOrCallback
          : callback;
    if (chunk === undefined) return end(undefined, encoding, callerCallback);
    const bytes = responseChunkBytes(chunk, encoding);
    let callbackSettled = false;
    pendingCallbacks += 1;
    try {
      return end(chunk, encoding, (error) => {
        if (callbackSettled) return;
        callbackSettled = true;
        if (error == null) flushedBytes += bytes;
        pendingCallbacks -= 1;
        tryComplete();
        callerCallback?.(error);
      });
    } catch (error: unknown) {
      pendingCallbacks -= 1;
      tryComplete();
      throw error;
    }
  }) as ServerResponse["end"];
}

function responseChunkBytes(
  chunk: ResponseChunk,
  encoding: BufferEncoding | undefined,
): number {
  return typeof chunk === "string"
    ? Buffer.byteLength(chunk, encoding)
    : chunk.byteLength;
}

function supportedMethod(method: string): OperationalHttpMethod | null {
  return method === "GET" ||
    method === "HEAD" ||
    method === "POST" ||
    method === "PATCH" ||
    method === "DELETE"
    ? method
    : null;
}

function statusClass(statusCode: number): StatusClass | null {
  if (statusCode >= 200 && statusCode < 300) return "2xx";
  if (statusCode >= 300 && statusCode < 400) return "3xx";
  if (statusCode >= 400 && statusCode < 500) return "4xx";
  if (statusCode >= 500 && statusCode < 600) return "5xx";
  return null;
}
