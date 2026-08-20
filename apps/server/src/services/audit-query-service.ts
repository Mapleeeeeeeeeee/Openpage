import { z } from "zod";
import type {
  AuditListFilter,
  AuditListQuery,
  AuditPage,
} from "@static-html-publishing/contracts";

import { DomainError } from "../domain/errors.js";
import {
  AuditQueryTemporarilyUnavailableError,
  type AuditCursorV1,
  type SqliteAuditRepository,
} from "../repositories/audit-repository.js";

export interface AuditCleanupWakeup {
  requestRunNow(): void;
}

const cursorSchema = z
  .object({
    v: z.literal(1),
    leaseId: z.uuid(),
    upper: z
      .object({
        occurredAt: z.number().int().nonnegative().safe(),
        id: z.uuid(),
      })
      .strict(),
    after: z
      .object({
        occurredAt: z.number().int().nonnegative().safe(),
        id: z.uuid(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export class AuditQueryService {
  public constructor(
    private readonly repository: Pick<
      SqliteAuditRepository,
      "startSnapshot" | "continueSnapshot" | "finishSnapshot"
    >,
    private readonly cleanup: AuditCleanupWakeup,
    private readonly now: () => number = Date.now,
  ) {}

  public list(query: AuditListQuery): AuditPage {
    const filter: AuditListFilter = {
      since: query.since ?? null,
      action: query.action ?? null,
      resourceId: query.resource ?? null,
      outcome: query.outcome ?? null,
      limit: query.limit ?? 100,
      cursor: query.cursor ?? null,
    };
    try {
      if (filter.cursor === null) {
        return this.repository.startSnapshot(
          {
            since: filter.since,
            action: filter.action,
            resourceId: filter.resourceId,
            outcome: filter.outcome,
            limit: filter.limit,
          },
          this.now(),
        );
      }

      const cursor = decodeCursor(filter.cursor);
      const result = this.repository.continueSnapshot(
        cursor,
        filter.limit,
        this.now(),
      );
      if (result.kind === "expired") {
        if (result.cleanupReady) this.cleanup.requestRunNow();
        throw invalidCursor();
      }
      if (result.page.nextCursor === null) {
        const finished = this.repository.finishSnapshot(
          cursor.leaseId,
          this.now(),
        );
        if (finished.cleanupReady) this.cleanup.requestRunNow();
      }
      return result.page;
    } catch (error: unknown) {
      if (error instanceof DomainError) throw error;
      if (error instanceof AuditQueryTemporarilyUnavailableError) {
        throw new DomainError(
          "AUDIT_QUERY_TEMPORARILY_UNAVAILABLE",
          "Audit history is temporarily unavailable",
          { retryAfterMs: error.retryAfterMs },
        );
      }
      if (
        error instanceof TypeError ||
        error instanceof SyntaxError ||
        error instanceof z.ZodError
      ) {
        throw invalidCursor();
      }
      throw error;
    }
  }
}

function decodeCursor(value: string): AuditCursorV1 {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch (error: unknown) {
    throw new TypeError("Audit cursor is malformed", { cause: error });
  }
  return cursorSchema.parse(decoded);
}

function invalidCursor(): DomainError {
  return new DomainError("INVALID_INPUT", "Audit cursor is invalid or expired");
}
