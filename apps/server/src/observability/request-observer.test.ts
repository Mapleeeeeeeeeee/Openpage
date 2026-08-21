import Fastify, { LogController } from "fastify";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";

import { AsyncOperationContextStore } from "./operation-context.js";
import {
  createRequestObserver,
  observeFlushedResponseBody,
  type ResponseBodyByteOutput,
} from "./request-observer.js";
import { ApplicationMetrics } from "./metrics.js";
import type {
  OperationalEventInput,
  StructuredLogger,
} from "./structured-logger.js";
import { ExpireDueSitesError } from "../repositories/site-repository.js";

describe("request observer", () => {
  it("waits for pending output callbacks before counting body bytes once", () => {
    const callbacks: Array<(error?: Error | null) => void> = [];
    const events = new EventEmitter();
    const output = {
      write: ((
        _chunk: unknown,
        encodingOrCallback?: unknown,
        callback?: unknown,
      ) => {
        callbacks.push(
          (typeof encodingOrCallback === "function"
            ? encodingOrCallback
            : callback) as (error?: Error | null) => void,
        );
        return true;
      }) as ResponseBodyByteOutput["write"],
      end: ((
        _chunk?: unknown,
        encodingOrCallback?: unknown,
        callback?: unknown,
      ) => {
        callbacks.push(
          (typeof encodingOrCallback === "function"
            ? encodingOrCallback
            : callback) as (error?: Error | null) => void,
        );
        return output;
      }) as ResponseBodyByteOutput["end"],
      once: events.once.bind(events) as ResponseBodyByteOutput["once"],
    } satisfies ResponseBodyByteOutput;
    let bytes = 0;
    observeFlushedResponseBody(output, (flushed) => {
      bytes += flushed;
    });

    output.write(Buffer.from("abc"));
    output.end("de");
    expect(bytes).toBe(0);
    events.emit("close");
    expect(bytes).toBe(0);
    callbacks[0]?.(null);
    expect(bytes).toBe(0);
    callbacks[0]?.(null);
    expect(bytes).toBe(0);
    callbacks[1]?.(new Error("socket aborted before flush"));
    expect(bytes).toBe(3);
    callbacks[1]?.(null);
    events.emit("finish");
    expect(bytes).toBe(3);
  });

  it("completes onError followed by onResponse once and abort followed by response once", async () => {
    const events: OperationalEventInput[] = [];
    const hooks = new Map<string, (...args: never[]) => unknown>();
    const observer = createRequestObserver({
      logger: { write: (event) => events.push(event) },
      contextStore: new AsyncOperationContextStore(),
      operationForRequest: () => "getHealth",
      roots: { appRoot: "/workspace" },
      nowMilliseconds: (() => {
        const values = [10, 25, 30, 50];
        return () => values.shift() ?? 50;
      })(),
    });
    observer.register({
      addHook(name: string, hook: (...args: never[]) => unknown) {
        hooks.set(name, hook);
      },
    } as never);
    const first = fakeRequest("req-error");
    const firstReply = fakeReply(500);
    runOnRequest(hooks, first, firstReply);
    await callHook(hooks, "onError", first, firstReply, new Error("private"));
    await callHook(hooks, "onResponse", first, firstReply);
    await callHook(hooks, "onResponse", first, firstReply);

    const second = fakeRequest("req-abort");
    const secondReply = fakeReply(200);
    runOnRequest(hooks, second, secondReply);
    await callHook(hooks, "onRequestAbort", second);
    await callHook(hooks, "onResponse", second, secondReply);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      event: "request.completed",
      requestId: "req-error",
      outcome: "failed",
      error: { className: "Error" },
    });
    expect(events[1]).toMatchObject({
      event: "request.aborted",
      requestId: "req-abort",
      outcome: "failed",
      diagnostic: "REQUEST_ABORTED",
    });
    expect(events.map((event) => event.durationMs)).toEqual([15, 20]);
  });

  it("writes exactly one correlated completion for success and handled errors", async () => {
    const events: OperationalEventInput[] = [];
    const logger: StructuredLogger = { write: (event) => events.push(event) };
    const contextStore = new AsyncOperationContextStore();
    const app = Fastify({
      logger: false,
      logController: new LogController({ disableRequestLogging: true }),
    });
    const observer = createRequestObserver({
      logger,
      contextStore,
      operationForRequest: () => "getHealth",
      roots: { appRoot: process.cwd() },
      nowMilliseconds: (() => {
        let now = 0;
        return () => ++now;
      })(),
    });
    observer.register(app);
    app.get("/ok", async () => ({
      operation: contextStore.require().operation,
    }));
    app.get("/fail", async (request, reply) => {
      const error = new Error("secret");
      observer.writeFailure(request, {
        component: "storage",
        event: "storage.cleanup.failed",
        diagnostic: "CLEANUP_FAILED",
        retryable: true,
        error,
      });
      observer.noteError(request, {
        error,
        errorCode: "INTERNAL_ERROR",
        statusCode: 500,
      });
      return reply.code(500).send({ error: "hidden" });
    });
    await app.ready();
    const success = await app.inject({
      method: "GET",
      url: "/ok",
      headers: { "x-request-id": "attacker" },
    });
    const failure = await app.inject({ method: "GET", url: "/fail" });
    expect(success.headers["x-request-id"]).toBeTruthy();
    expect(success.headers["x-request-id"]).not.toBe("attacker");
    expect(failure.headers["x-request-id"]).toBeTruthy();
    expect(success.json()).toEqual({ operation: "getHealth" });
    expect(events).toHaveLength(3);
    expect(events.map((event) => event.requestId)).toEqual([
      success.headers["x-request-id"],
      failure.headers["x-request-id"],
      failure.headers["x-request-id"],
    ]);
    expect(events[1]).toMatchObject({
      component: "storage",
      event: "storage.cleanup.failed",
      retryable: true,
    });
    expect(events[2]).toMatchObject({
      outcome: "failed",
      level: "error",
      errorCode: "INTERNAL_ERROR",
    });
    expect(events[1]?.correlationId).toBe(events[2]?.correlationId);
    await app.close();
  });

  it("classifies a wrapped SQLite busy cause in the HTTP completion", async () => {
    const events: OperationalEventInput[] = [];
    const app = Fastify({ logger: false });
    const observer = createRequestObserver({
      logger: { write: (event) => events.push(event) },
      contextStore: new AsyncOperationContextStore(),
      operationForRequest: () => "updateSiteRetention",
      roots: { appRoot: process.cwd() },
    });
    observer.register(app);
    app.get("/busy", async (request, reply) => {
      const busy = Object.assign(new Error("private SQLite message"), {
        code: "SQLITE_BUSY",
      });
      observer.noteError(request, {
        error: new ExpireDueSitesError([], busy),
        errorCode: "INTERNAL_ERROR",
        statusCode: 500,
      });
      return reply.code(500).send({ error: "hidden" });
    });

    expect((await app.inject({ method: "GET", url: "/busy" })).statusCode).toBe(
      500,
    );
    expect(events).toEqual([
      expect.objectContaining({
        event: "request.completed",
        level: "warn",
        component: "database",
        diagnostic: "SQLITE_BUSY",
        retryable: true,
        outcome: "failed",
        error: expect.objectContaining({
          cause: expect.objectContaining({ systemCode: "SQLITE_BUSY" }),
        }),
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain("private SQLite message");
    await app.close();
  });

  it("exports an accepted request as in-flight until its response completes", async () => {
    const metrics = new ApplicationMetrics();
    const app = Fastify({ logger: false });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observer = createRequestObserver({
      logger: { write() {} },
      contextStore: new AsyncOperationContextStore(),
      operationForRequest: () => "getHealth",
      roots: { appRoot: process.cwd() },
      metrics,
    });
    observer.register(app);
    app.get("/barrier", async () => {
      await barrier;
      return { ok: true };
    });

    const responsePromise = app.inject({ method: "GET", url: "/barrier" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(await metrics.registry.metrics()).toContain(
      'page_http_requests_in_flight{plane="management",operation="getHealth",method="GET"} 1',
    );
    release();
    expect((await responsePromise).statusCode).toBe(200);
    expect(await metrics.registry.metrics()).toContain(
      'page_http_requests_in_flight{plane="management",operation="getHealth",method="GET"} 0',
    );
    await app.close();
  });
});

function fakeRequest(id: string) {
  return { id, method: "GET" } as never;
}

function fakeReply(statusCode: number) {
  return {
    statusCode,
    header() {
      return this;
    },
  } as never;
}

function runOnRequest(
  hooks: Map<string, (...args: never[]) => unknown>,
  request: never,
  reply: never,
): void {
  const hook = hooks.get("onRequest");
  if (hook === undefined) throw new Error("Missing onRequest hook");
  hook(request, reply, (() => undefined) as never);
}

async function callHook(
  hooks: Map<string, (...args: never[]) => unknown>,
  name: string,
  ...args: never[]
): Promise<void> {
  const hook = hooks.get(name);
  if (hook === undefined) throw new Error(`Missing ${name} hook`);
  await hook(...args);
}
