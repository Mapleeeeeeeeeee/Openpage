import { performance } from "node:perf_hooks";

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

type RequestObservationState = {
  context: OperationContext;
  startMilliseconds: number;
  completionWritten: boolean;
  error: unknown;
  errorCode: ErrorCode | null;
  classification: OperationalErrorClassification | null;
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
}

export function createRequestObserver(options: {
  logger: StructuredLogger;
  contextStore: OperationContextStore;
  operationForRequest(request: FastifyRequest): string;
  roots: { appRoot: string; dataDirectory?: string };
  nowMilliseconds?: () => number;
}): RequestObserver {
  const states = new WeakMap<FastifyRequest, RequestObservationState>();
  const nowMilliseconds = options.nowMilliseconds ?? (() => performance.now());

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
      durationMs: Math.max(0, nowMilliseconds() - state.startMilliseconds),
      errorCode: state.errorCode,
      statusClass: statusCode === null ? null : statusClass(statusCode),
      method: supportedMethod(request.method),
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
        const context = createHttpOperationContext({
          operation: options.operationForRequest(request),
          requestId,
        });
        states.set(request, {
          context,
          startMilliseconds: nowMilliseconds(),
          completionWritten: false,
          error: null,
          errorCode: null,
          classification: null,
        });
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
  };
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
