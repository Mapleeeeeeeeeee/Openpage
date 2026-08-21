import {
  errorCodeSchema,
  createAuditAttemptInput,
  type AuditAttemptInput,
  type AuditAttemptIntent,
  type AuditAttemptResult,
  type AuditIdentity,
  type AuditInput,
  type ErrorCode,
} from "@static-html-publishing/contracts";
import { randomUUID } from "node:crypto";

import type { OperationContextStore } from "../observability/operation-context.js";
import {
  emptyMeasurements,
  sanitizeError,
  type StructuredLogger,
} from "../observability/structured-logger.js";
import {
  type AuditWriteObserver,
  type AuditWriter,
  ObservedAuditWriteError,
} from "../repositories/audit-repository.js";

export type AuditAttemptToken = object;

export type AuditAttemptRecorder = Pick<AuditAttemptObserver, "recordOnce">;

export const NOOP_AUDIT_ATTEMPT_OBSERVER: AuditAttemptRecorder = Object.freeze({
  recordOnce: () => undefined,
});

export class AuditAttemptObserver {
  readonly #recorded = new WeakSet<object>();

  public constructor(
    private readonly writer: Pick<AuditWriter, "insertAttempt">,
    private readonly writeObserver?: AuditWriteObserver,
  ) {}

  public recordOnce(token: AuditAttemptToken, input: AuditAttemptInput): void {
    if (this.#recorded.has(token)) return;
    this.#recorded.add(token);
    try {
      this.writer.insertAttempt(input);
    } catch (error: unknown) {
      // Rejected and failed attempts are best effort. The writer owns the
      // failure metric and operational log for each physical insert failure.
      if (!(error instanceof ObservedAuditWriteError)) {
        this.writeObserver?.auditWriteFailed({ audit: input, error });
      }
    }
  }
}

export class StructuredAuditWriteObserver implements AuditWriteObserver {
  public constructor(
    private readonly logger: StructuredLogger,
    private readonly roots: { appRoot: string; dataDirectory?: string },
  ) {}

  public auditWriteFailed(input: { audit: AuditInput; error: unknown }): void {
    this.logger.write({
      level: "error",
      component: "audit",
      event: "audit.write.failed",
      diagnostic: "AUDIT_WRITE_FAILED",
      retryable: false,
      operation: input.audit.action.replaceAll("_", "."),
      correlationId: input.audit.correlationId,
      requestId: input.audit.requestId,
      outcome: "failed",
      durationMs: null,
      errorCode:
        input.audit.errorCode === null
          ? "INTERNAL_ERROR"
          : input.audit.errorCode,
      statusClass: null,
      method: null,
      siteId: input.audit.resourceId,
      deploymentId: null,
      error: sanitizeError(input.error, this.roots),
      measurements: emptyMeasurements(),
    });
  }
}

export function completeAuditAttempt(
  intent: AuditAttemptIntent,
  result: AuditAttemptResult,
): AuditAttemptInput {
  return createAuditAttemptInput(intent, result);
}

export function createAuditAttemptToken(): AuditAttemptToken {
  return {};
}

export function auditIdentityFromContext(input: {
  contextStore: OperationContextStore | undefined;
  occurredAt: Date;
  fallbackActor: "anonymous" | "system";
}): AuditIdentity {
  const context = input.contextStore?.current() ?? null;
  if (context !== null) {
    return {
      occurredAt: input.occurredAt.getTime(),
      requestId: context.requestId,
      correlationId: context.correlationId,
      actor: context.actor,
    };
  }
  return {
    occurredAt: input.occurredAt.getTime(),
    requestId: null,
    correlationId: randomUUID(),
    actor: { type: input.fallbackActor, id: null },
  };
}

export function auditOutcomeForError(error: unknown): {
  outcome: "rejected" | "failed";
  errorCode: ErrorCode;
} {
  const code =
    error instanceof Error && "code" in error
      ? (error as Error & { code?: unknown }).code
      : undefined;
  const parsedCode = errorCodeSchema.safeParse(code);
  if (parsedCode.success) {
    return {
      outcome: parsedCode.data === "INTERNAL_ERROR" ? "failed" : "rejected",
      errorCode: parsedCode.data,
    };
  }
  return { outcome: "failed", errorCode: "INTERNAL_ERROR" };
}
