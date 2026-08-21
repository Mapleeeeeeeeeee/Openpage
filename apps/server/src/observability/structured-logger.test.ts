import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import {
  createStructuredLogger,
  emptyMeasurements,
  sanitizeError,
  type LogStream,
  type OperationalEventInput,
} from "./structured-logger.js";

function event(
  overrides: Partial<OperationalEventInput> = {},
): OperationalEventInput {
  return {
    level: "info",
    component: "http",
    event: "request.completed",
    diagnostic: null,
    retryable: false,
    operation: "listSites",
    correlationId: "11111111-1111-4111-8111-111111111111",
    requestId: "req-1",
    outcome: "succeeded",
    durationMs: 1,
    errorCode: null,
    statusClass: "2xx",
    method: "GET",
    siteId: null,
    deploymentId: null,
    error: null,
    measurements: emptyMeasurements(),
    ...overrides,
  };
}

describe("structured logger", () => {
  it("owns a millisecond RFC3339 timestamp and writes one JSON line", () => {
    let output = "";
    const now = vi.fn(() => new Date("2026-08-20T01:02:03.004Z"));
    const logger = createStructuredLogger({
      stdout: {
        write: (chunk) => {
          output += chunk;
        },
      },
      clock: { now },
    });
    logger.write(event());
    expect(output.endsWith("\n")).toBe(true);
    expect(output.split("\n")).toHaveLength(2);
    expect(JSON.parse(output)).toMatchObject({
      timestamp: "2026-08-20T01:02:03.004Z",
      operation: "listSites",
    });
    expect(now).toHaveBeenCalledOnce();
  });

  it("routes error and fatal events to stderr", () => {
    let stdout = "";
    let stderr = "";
    const logger = createStructuredLogger({
      stdout: { write: (chunk) => (stdout += chunk) },
      stderr: { write: (chunk) => (stderr += chunk) },
    });
    logger.write(event({ level: "error", outcome: "failed" }));
    logger.write(event({ level: "fatal", outcome: "failed" }));
    expect(stdout).toBe("");
    expect(stderr.trim().split("\n")).toHaveLength(2);
    expect(stderr).not.toContain("undefined");
  });

  it("rejects invalid clocks", () => {
    const logger = createStructuredLogger({
      clock: { now: () => new Date(Number.NaN) },
    });
    expect(() => logger.write(event())).toThrow("invalid date");
  });

  it.each([
    ["timestamp injection", { timestamp: "2026-01-01T00:00:00.000Z" }],
    ["unknown level", { level: "notice" }],
    ["unknown component", { component: "network" }],
    ["unknown event", { event: "request.started" }],
    ["unknown diagnostic", { diagnostic: "RAW_ERROR" }],
    ["non-boolean retryability", { retryable: "true" }],
    ["empty operation", { operation: "" }],
    ["URL-shaped operation", { operation: "https://private.example" }],
    ["invalid correlation UUID", { correlationId: "correlation" }],
    ["invalid request ID", { requestId: " request id " }],
    ["unknown method", { method: "PUT" }],
    ["unknown status class", { statusClass: "9xx" }],
    ["unknown outcome", { outcome: "pending" }],
    ["unknown error code", { errorCode: "PRIVATE_FAILURE" }],
    ["invalid Site UUID", { siteId: "site" }],
    ["invalid Deployment UUID", { deploymentId: "deployment" }],
    ["negative duration", { durationMs: -1 }],
    ["non-finite duration", { durationMs: Number.NaN }],
    [
      "negative measurement",
      { measurements: { ...emptyMeasurements(), bytes: -1 } },
    ],
    [
      "fractional count",
      { measurements: { ...emptyMeasurements(), fileCount: 1.5 } },
    ],
    [
      "unknown measurement",
      { measurements: { ...emptyMeasurements(), token: "secret" } },
    ],
    [
      "raw nested error message",
      {
        error: {
          className: "Error",
          systemCode: null,
          frames: [],
          cause: null,
          aggregate: [],
          truncated: false,
          message: "secret",
        },
      },
    ],
    [
      "invalid nested stack line",
      {
        error: {
          className: "Error",
          systemCode: null,
          frames: [{ file: "app.ts", line: -1, column: 1 }],
          cause: null,
          aggregate: [],
          truncated: false,
        },
      },
    ],
    [
      "raw nested stack path",
      {
        error: {
          className: "Error",
          systemCode: null,
          frames: [{ file: "/private/secret.ts", line: 1, column: 1 }],
          cause: null,
          aggregate: [],
          truncated: false,
        },
      },
    ],
    [
      "invalid nested error class",
      {
        error: {
          className: "SecretNamedError",
          systemCode: "SECRET_TOKEN",
          frames: [],
          cause: null,
          aggregate: [],
          truncated: false,
        },
      },
    ],
  ])("rejects %s before reading the clock or writing", (_name, mutation) => {
    let output = "";
    const now = vi.fn(() => new Date("2026-08-20T01:02:03.004Z"));
    const logger = createStructuredLogger({
      stdout: { write: (chunk) => (output += chunk) },
      clock: { now },
    });
    expect(() => logger.write({ ...event(), ...mutation } as never)).toThrow();
    expect(now).not.toHaveBeenCalled();
    expect(output).toBe("");
  });

  it("sanitizes frames, cause cycles, aggregates, and raw messages", () => {
    const inner = new Error("token=secret /private/data/input.html");
    inner.stack =
      "Error: token=secret\n    at run (/workspace/app/src/run.ts:12:3)";
    const outer = new AggregateError([inner], "filename.html", {
      cause: inner,
    });
    Object.defineProperty(inner, "cause", { value: outer });
    const sanitized = sanitizeError(outer, {
      appRoot: "/workspace/app",
      dataDirectory: "/private/data",
    });
    expect(sanitized?.cause?.frames[0]?.file).toBe("$APP_ROOT/src/run.ts");
    expect(JSON.stringify(sanitized)).not.toContain("secret");
    expect(JSON.stringify(sanitized)).not.toContain("filename.html");
    expect(sanitized?.truncated).toBe(true);
  });

  it("keeps recognized errno codes but rejects arbitrary error codes", () => {
    const errno = Object.assign(new Error("private"), { code: "EACCES" });
    const arbitrary = Object.assign(new Error("private"), {
      code: "SECRET_TOKEN",
    });
    expect(sanitizeError(errno, { appRoot: "/workspace" })?.systemCode).toBe(
      "EACCES",
    );
    expect(
      sanitizeError(arbitrary, { appRoot: "/workspace" })?.systemCode,
    ).toBeNull();
  });

  it("uses a fixed non-recursive stderr fallback when output fails", () => {
    let fallback = "";
    const throwing: LogStream = {
      write: () => {
        throw new Error("stream secret");
      },
    };
    const stderr: LogStream = {
      write: (chunk) => {
        fallback += chunk;
      },
    };
    createStructuredLogger({ stdout: throwing, stderr }).write(event());
    expect(fallback).toBe(
      '{"level":"error","component":"http","event":"structured_logger.failed"}\n',
    );
  });

  it("attempts the fixed fallback once when the primary stderr write fails", () => {
    const lines: string[] = [];
    let attempts = 0;
    const stderr: LogStream = {
      write(chunk) {
        attempts += 1;
        if (attempts === 1) throw new Error("primary stderr secret");
        lines.push(chunk);
      },
    };

    createStructuredLogger({ stderr }).write(
      event({ level: "error", outcome: "failed" }),
    );

    expect(attempts).toBe(2);
    expect(lines).toEqual([
      '{"level":"error","component":"http","event":"structured_logger.failed"}\n',
    ]);
  });

  it("handles an asynchronous stdout failure once and keeps later writes bounded", () => {
    const stdout = new ObservableLogStream();
    const stderr = new ObservableLogStream();
    const logger = createStructuredLogger({ stdout, stderr });

    stdout.emit("error", new Error("token=private /private/path"));
    stdout.emit("error", new Error("a second private failure"));
    logger.write(event());

    expect(stderr.lines).toEqual([
      '{"level":"error","component":"http","event":"structured_logger.failed"}\n',
    ]);
    expect(stderr.lines.join("")).not.toContain("private");
    logger.dispose?.();
  });

  it("swallows stderr failures without recursive fallback or unhandled errors", () => {
    const stdout = new ObservableLogStream(() => {
      throw new Error("stdout secret");
    });
    const stderr = new ObservableLogStream(() => {
      throw new Error("stderr secret");
    });
    const logger = createStructuredLogger({ stdout, stderr });

    expect(() => logger.write(event())).not.toThrow();
    expect(() =>
      stderr.emit("error", new Error("async stderr secret")),
    ).not.toThrow();
    expect(() => logger.write(event({ level: "error" }))).not.toThrow();
    expect(stderr.writeAttempts).toBe(1);
    logger.dispose?.();
  });

  it("shares one stream listener and removes it after the final logger is disposed", () => {
    const stdout = new ObservableLogStream();
    const stderr = new ObservableLogStream();
    const first = createStructuredLogger({ stdout, stderr });
    const second = createStructuredLogger({ stdout, stderr });

    expect(stdout.listenerCount("error")).toBe(1);
    expect(stderr.listenerCount("error")).toBe(1);
    first.dispose?.();
    expect(stdout.listenerCount("error")).toBe(1);
    second.dispose?.();
    expect(stdout.listenerCount("error")).toBe(0);
    expect(stderr.listenerCount("error")).toBe(0);
  });
});

class ObservableLogStream extends EventEmitter implements LogStream {
  readonly lines: string[] = [];
  writeAttempts = 0;

  constructor(private readonly beforeWrite?: () => void) {
    super();
  }

  write(chunk: string): unknown {
    this.writeAttempts += 1;
    this.beforeWrite?.();
    this.lines.push(chunk);
    return true;
  }
}
