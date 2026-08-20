import {
  errorCodeSchema,
  type AuditAttemptInput,
  type AuditAction,
  type AuditIdentity,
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
  auditInsertFailureWasObserved,
  type AuditWriter,
} from "../repositories/audit-repository.js";

export type AuditAttemptToken = object;

export interface AuditWriteFailureObserver {
  auditWriteFailed(input: {
    operation: AuditAction;
    outcome: "rejected" | "failed";
  }): void;
}

export class AuditAttemptObserver {
  readonly #recorded = new WeakSet<object>();

  public constructor(
    private readonly writer: Pick<AuditWriter, "insertAttempt">,
    private readonly logger: StructuredLogger,
    private readonly roots: { appRoot: string; dataDirectory?: string },
    private readonly metrics: AuditWriteFailureObserver = {
      auditWriteFailed: () => undefined,
    },
  ) {}

  public recordOnce(token: AuditAttemptToken, input: AuditAttemptInput): void {
    if (this.#recorded.has(token)) return;
    this.#recorded.add(token);
    try {
      this.writer.insertAttempt(input);
    } catch (error: unknown) {
      if (!auditInsertFailureWasObserved(error)) {
        this.metrics.auditWriteFailed({
          operation: input.action,
          outcome: input.outcome,
        });
      }
      this.logger.write({
        level: "error",
        component: "audit",
        event: "audit.write.failed",
        diagnostic: "AUDIT_WRITE_FAILED",
        retryable: false,
        operation: input.action.replaceAll("_", "."),
        correlationId: input.correlationId,
        requestId: input.requestId,
        outcome: "failed",
        durationMs: null,
        errorCode: input.errorCode,
        statusClass: null,
        method: null,
        siteId: input.resourceId,
        deploymentId: null,
        error: sanitizeError(error, this.roots),
        measurements: emptyMeasurements(),
      });
    }
  }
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
