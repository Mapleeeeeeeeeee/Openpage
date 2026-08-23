import path from "node:path";

import type { ErrorCode } from "@static-html-publishing/contracts";
import { errorCodeSchema } from "@static-html-publishing/contracts";
import { z } from "zod";

const logLevelSchema = z.enum(["debug", "info", "warn", "error", "fatal"]);
const componentSchema = z.enum([
  "application",
  "http",
  "publishing",
  "artifact",
  "storage",
  "database",
  "retention",
  "scheduler",
  "audit",
  "metrics",
  "cli",
]);
const operationalEventNameSchema = z.enum([
  "request.completed",
  "request.aborted",
  "site.created",
  "deployment.published",
  "deployment.publish.failed",
  "deployment.rolled_back",
  "retention.changed",
  "site.expired",
  "site.restored",
  "site.purged",
  "site.deleted",
  "storage.cleanup.failed",
  "storage.reconcile.failed",
  "audit.write.failed",
  "audit.cleanup.completed",
  "audit.cleanup.failed",
  "scheduler.run.failed",
  "application.start.failed",
]);
const safeDiagnosticCodeSchema = z.enum([
  "EXPECTED_DOMAIN_REJECTION",
  "UPLOAD_POLICY_REJECTION",
  "SQLITE_BUSY",
  "SQLITE_OPERATION_FAILED",
  "FILESYSTEM_OPERATION_FAILED",
  "AUDIT_WRITE_FAILED",
  "CLEANUP_FAILED",
  "RECONCILE_FAILED",
  "REQUEST_ABORTED",
  "CONFIG_PUBLIC_HOST_CONFLICT",
  "CONFIG_METRICS_HOST_INVALID",
  "STARTUP_FAILED",
  "UNEXPECTED_FAILURE",
]);
const operationalOutcomeSchema = z.enum(["succeeded", "rejected", "failed"]);
const statusClassSchema = z.enum(["2xx", "3xx", "4xx", "5xx"]);
const httpMethodSchema = z.enum(["GET", "HEAD", "POST", "PATCH", "DELETE"]);
export type LogLevel = z.infer<typeof logLevelSchema>;
export type Component = z.infer<typeof componentSchema>;
export type StartupComponent = Extract<
  Component,
  | "application"
  | "audit"
  | "retention"
  | "artifact"
  | "http"
  | "metrics"
  | "database"
>;
export type OperationalEventName = z.infer<typeof operationalEventNameSchema>;
export type SafeDiagnosticCode = z.infer<typeof safeDiagnosticCodeSchema>;
export type OperationalOutcome = z.infer<typeof operationalOutcomeSchema>;
export type StatusClass = z.infer<typeof statusClassSchema>;
export type OperationalHttpMethod = z.infer<typeof httpMethodSchema>;
export type SanitizedStackFrame = {
  file: string;
  line: number | null;
  column: number | null;
};
export type SanitizedError = {
  className: string;
  systemCode: string | null;
  frames: readonly SanitizedStackFrame[];
  cause: SanitizedError | null;
  aggregate: readonly SanitizedError[];
  truncated: boolean;
};
export type OperationalMeasurements = {
  queueDepth: number | null;
  deletedCount: number | null;
  bytes: number | null;
  fileCount: number | null;
  retryAfterMs: number | null;
  consecutiveFailures: number | null;
};
export type Rfc3339UtcMilliseconds = string & {
  readonly __rfc3339UtcMilliseconds: unique symbol;
};
export type OperationalEvent = {
  timestamp: Rfc3339UtcMilliseconds;
  level: LogLevel;
  component: Component;
  event: OperationalEventName;
  diagnostic: SafeDiagnosticCode | null;
  retryable: boolean;
  operation: string;
  correlationId: string;
  requestId: string | null;
  outcome: OperationalOutcome;
  durationMs: number | null;
  errorCode: ErrorCode | null;
  statusClass: StatusClass | null;
  method: OperationalHttpMethod | null;
  siteId: string | null;
  deploymentId: string | null;
  error: SanitizedError | null;
  measurements: OperationalMeasurements;
};
export type OperationalEventInput = Omit<OperationalEvent, "timestamp">;
export interface StructuredLogger {
  write(event: OperationalEventInput): void;
  dispose?(): void;
}
export type LoggerClock = { now(): Date };
export type LogStream = {
  write(chunk: string): unknown;
  on?(event: "error", listener: (error: unknown) => void): unknown;
  off?(event: "error", listener: (error: unknown) => void): unknown;
};

const KNOWN_ERROR_CLASS_NAMES = [
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "AggregateError",
  "DomainError",
  "ArtifactStorageError",
  "ApplicationStartupCancelledError",
  "ApplicationStartupPhaseError",
] as const;
const KNOWN_ERROR_CLASSES = new Set<string>(KNOWN_ERROR_CLASS_NAMES);
const SYSTEM_CODE = /^(?:E[A-Z0-9_]{0,63}|SQLITE_[A-Z0-9_]{1,56})$/u;
const visibleRequestIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\x21-\x7e]+$/u);
const sanitizedStackFrameSchema = z
  .object({
    file: z
      .string()
      .min(1)
      .max(1024)
      .refine(
        (file) =>
          !/^(?:[A-Za-z]:[\\/]|\/)/u.test(file) &&
          !file.includes("://") &&
          !file.includes("?") &&
          !file.includes("#"),
        "Stack frame path must already be sanitized",
      ),
    line: z.number().int().nonnegative().nullable(),
    column: z.number().int().nonnegative().nullable(),
  })
  .strict();
const sanitizedErrorSchema: z.ZodType<SanitizedError> = z.lazy(() =>
  z
    .object({
      className: z.enum(KNOWN_ERROR_CLASS_NAMES),
      systemCode: z.string().regex(SYSTEM_CODE).nullable(),
      frames: z.array(sanitizedStackFrameSchema).max(20),
      cause: sanitizedErrorSchema.nullable(),
      aggregate: z.array(sanitizedErrorSchema).max(10),
      truncated: z.boolean(),
    })
    .strict(),
);
const operationalMeasurementsSchema = z
  .object({
    queueDepth: z.number().int().nonnegative().nullable(),
    deletedCount: z.number().int().nonnegative().nullable(),
    bytes: z.number().int().nonnegative().nullable(),
    fileCount: z.number().int().nonnegative().nullable(),
    retryAfterMs: z.number().int().nonnegative().nullable(),
    consecutiveFailures: z.number().int().nonnegative().nullable(),
  })
  .strict();
const operationalEventInputSchema: z.ZodType<OperationalEventInput> = z
  .object({
    level: logLevelSchema,
    component: componentSchema,
    event: operationalEventNameSchema,
    diagnostic: safeDiagnosticCodeSchema.nullable(),
    retryable: z.boolean(),
    operation: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z][A-Za-z0-9.]*$/u),
    correlationId: z.uuid(),
    requestId: visibleRequestIdSchema.nullable(),
    outcome: operationalOutcomeSchema,
    durationMs: z.number().nonnegative().nullable(),
    errorCode: errorCodeSchema.nullable(),
    statusClass: statusClassSchema.nullable(),
    method: httpMethodSchema.nullable(),
    siteId: z.uuid().nullable(),
    deploymentId: z.uuid().nullable(),
    error: sanitizedErrorSchema.nullable(),
    measurements: operationalMeasurementsSchema,
  })
  .strict();
const FALLBACK =
  '{"level":"error","component":"http","event":"structured_logger.failed"}\n';
const defaultClock: LoggerClock = { now: () => new Date() };
type StreamFailureSubscriber = () => void;
type StreamErrorCoordinator = {
  subscribers: Set<StreamFailureSubscriber>;
  listener: (error: unknown) => void;
};
const streamErrorCoordinators = new WeakMap<object, StreamErrorCoordinator>();

export function emptyMeasurements(): OperationalMeasurements {
  return {
    queueDepth: null,
    deletedCount: null,
    bytes: null,
    fileCount: null,
    retryAfterMs: null,
    consecutiveFailures: null,
  };
}

export function createStructuredLogger(
  options: {
    stdout?: LogStream;
    stderr?: LogStream;
    clock?: LoggerClock;
  } = {},
): StructuredLogger {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const clock = options.clock ?? defaultClock;
  let stdoutFailed = false;
  let stderrFailed = false;
  let fallbackAttempted = false;
  let disposed = false;

  const writeFallback = (): void => {
    if (fallbackAttempted || disposed) return;
    fallbackAttempted = true;
    try {
      stderr.write(FALLBACK);
    } catch {
      stderrFailed = true;
    }
  };
  const failStdout = (): void => {
    if (stdoutFailed || disposed) return;
    stdoutFailed = true;
    writeFallback();
  };
  const failStderr = (): void => {
    if (stderrFailed || disposed) return;
    stderrFailed = true;
    writeFallback();
  };
  const unsubscribe =
    stdout === stderr
      ? subscribeToStreamFailure(stdout, () => {
          stdoutFailed = true;
          stderrFailed = true;
          writeFallback();
        })
      : combineUnsubscribers(
          subscribeToStreamFailure(stdout, failStdout),
          subscribeToStreamFailure(stderr, failStderr),
        );

  return {
    write(input) {
      const validated = operationalEventInputSchema.parse(input);
      const now = clock.now();
      if (!Number.isFinite(now.getTime())) {
        throw new TypeError("Logger clock returned an invalid date");
      }
      const event: OperationalEvent = {
        timestamp: now.toISOString() as Rfc3339UtcMilliseconds,
        ...validated,
      };
      const targetIsStderr =
        validated.level === "error" || validated.level === "fatal";
      if (
        (targetIsStderr && stderrFailed) ||
        (!targetIsStderr && stdoutFailed)
      ) {
        return;
      }
      try {
        const line = `${JSON.stringify(event)}\n`;
        (targetIsStderr ? stderr : stdout).write(line);
      } catch {
        if (targetIsStderr) failStderr();
        else failStdout();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
    },
  };
}

function combineUnsubscribers(
  first: () => void,
  second: () => void,
): () => void {
  return () => {
    first();
    second();
  };
}

function subscribeToStreamFailure(
  stream: LogStream,
  subscriber: StreamFailureSubscriber,
): () => void {
  if (stream.on === undefined || stream.off === undefined)
    return () => undefined;
  const streamObject = stream as object;
  let coordinator = streamErrorCoordinators.get(streamObject);
  if (coordinator === undefined) {
    const subscribers = new Set<StreamFailureSubscriber>();
    const listener = (): void => {
      for (const current of [...subscribers]) current();
    };
    coordinator = { subscribers, listener };
    streamErrorCoordinators.set(streamObject, coordinator);
    stream.on("error", listener);
  }
  coordinator.subscribers.add(subscriber);
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    coordinator?.subscribers.delete(subscriber);
    if (coordinator?.subscribers.size !== 0) return;
    stream.off?.("error", coordinator.listener);
    streamErrorCoordinators.delete(streamObject);
  };
}

export function sanitizeError(
  error: unknown,
  roots: { appRoot: string; dataDirectory?: string },
): SanitizedError | null {
  if (!(error instanceof Error)) return null;
  const seen = new Set<Error>();
  return sanitizeAtDepth(error, roots, seen, 0);
}

function sanitizeAtDepth(
  error: Error,
  roots: { appRoot: string; dataDirectory?: string },
  seen: Set<Error>,
  depth: number,
): SanitizedError {
  const cutOff = depth >= 5 || seen.has(error);
  if (cutOff) {
    return {
      className: safeClassName(error),
      systemCode: safeSystemCode(error),
      frames: [],
      cause: null,
      aggregate: [],
      truncated: true,
    };
  }
  seen.add(error);
  const cause =
    error.cause instanceof Error
      ? sanitizeAtDepth(error.cause, roots, seen, depth + 1)
      : null;
  const children =
    error instanceof AggregateError
      ? [...error.errors].filter((item): item is Error => item instanceof Error)
      : [];
  const aggregate = children
    .slice(0, 10)
    .map((child) => sanitizeAtDepth(child, roots, seen, depth + 1));
  return {
    className: safeClassName(error),
    systemCode: safeSystemCode(error),
    frames: parseFrames(error.stack, roots),
    cause,
    aggregate,
    truncated:
      children.length > 10 ||
      cause?.truncated === true ||
      aggregate.some((child) => child.truncated),
  };
}

function safeClassName(error: Error): string {
  return KNOWN_ERROR_CLASSES.has(error.name) ? error.name : "Error";
}

function safeSystemCode(error: Error): string | null {
  const value = (error as Error & { code?: unknown }).code;
  return typeof value === "string" && SYSTEM_CODE.test(value) ? value : null;
}

function parseFrames(
  stack: string | undefined,
  roots: { appRoot: string; dataDirectory?: string },
): SanitizedStackFrame[] {
  if (stack === undefined) return [];
  return stack
    .split("\n")
    .slice(1, 21)
    .flatMap((line) => {
      const match = /(?:\(|\s)([^()\s]+):(\d+):(\d+)\)?$/u.exec(line.trim());
      if (match?.[1] === undefined) return [];
      return [
        {
          file: sanitizeFrameFile(match[1], roots),
          line: Number(match[2]),
          column: Number(match[3]),
        },
      ];
    });
}

function sanitizeFrameFile(
  rawFile: string,
  roots: { appRoot: string; dataDirectory?: string },
): string {
  const file = rawFile.replace(/[?#].*$/u, "");
  if (file.startsWith("node:")) return file;
  const candidates = [
    ...(roots.dataDirectory === undefined
      ? []
      : [
          {
            root: path.resolve(roots.dataDirectory),
            replacement: "$APP_DATA_DIR",
          },
        ]),
    { root: path.resolve(roots.appRoot), replacement: "$APP_ROOT" },
  ].sort((left, right) => right.root.length - left.root.length);
  for (const candidate of candidates) {
    const resolved = path.resolve(file.replace(/^file:\/\//u, ""));
    if (
      resolved === candidate.root ||
      resolved.startsWith(`${candidate.root}${path.sep}`)
    ) {
      return `${candidate.replacement}${resolved.slice(candidate.root.length).split(path.sep).join("/")}`;
    }
  }
  if (path.isAbsolute(file) || file.startsWith("file://")) {
    const normalized = file.replace(/^file:\/\//u, "");
    const nodeModules = normalized.lastIndexOf(
      `${path.sep}node_modules${path.sep}`,
    );
    if (nodeModules >= 0) {
      const tail = normalized.slice(
        nodeModules + `${path.sep}node_modules${path.sep}`.length,
      );
      const parts = tail.split(path.sep);
      const packageName = parts[0]?.startsWith("@")
        ? parts.slice(0, 2).join("/")
        : parts[0];
      return `${packageName ?? "package"}/${path.basename(normalized)}`;
    }
    return `application/${path.basename(normalized)}`;
  }
  return path.basename(file);
}
