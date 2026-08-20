import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import {
  auditAttemptInputSchema,
  auditSuccessInputSchema,
  type AuditAction,
  type AuditAttemptInput,
  type AuditEvent,
  type AuditInput,
  type AuditListFilter,
  type AuditOutcome,
  type AuditPage,
  type AuditSuccessInput,
  type ErrorCode,
} from "@static-html-publishing/contracts";
import type Database from "better-sqlite3";
import {
  NOOP_METRICS,
  type MetricsObserver,
} from "../observability/metrics.js";

export const AUDIT_SNAPSHOT_LEASE_MS = 10 * 60 * 1_000;
const observedAuditInsertFailures = new WeakSet<object>();

export function auditInsertFailureWasObserved(error: unknown): boolean {
  return typeof error === "object" && error !== null && observedAuditInsertFailures.has(error);
}

export type AuditCursorV1 = {
  v: 1;
  leaseId: string;
  upper: { occurredAt: number; id: string };
  after: { occurredAt: number; id: string } | null;
};
export type PreparedAuditSuccess = Readonly<{
  input: AuditSuccessInput;
  metadataJson: string;
}>;
export type AuditContinuationResult =
  | { kind: "page"; page: AuditPage }
  | { kind: "expired"; cleanupReady: boolean; nextExpiryAt: number | null };
export type AuditCleanupDecision =
  { kind: "ready" } | { kind: "waiting"; nextExpiryAt: number };
export type AuditCleanupResult =
  | { kind: "idle" }
  | { kind: "waiting"; nextExpiryAt: number }
  | { kind: "completed"; deletedCount: number; cutoff: number };

export class AuditQueryTemporarilyUnavailableError extends Error {
  public constructor(readonly retryAfterMs: number) {
    super("Audit history is temporarily unavailable during cleanup");
    this.name = "AuditQueryTemporarilyUnavailableError";
  }
}

export interface AuditWriter {
  insertSuccess(input: AuditSuccessInput): void;
  insertAttempt(input: AuditAttemptInput): void;
}

type AuditRow = {
  id: string;
  occurred_at: number;
  request_id: string | null;
  correlation_id: string;
  actor_type: "anonymous" | "system";
  actor_id: null;
  action: AuditAction;
  resource_type: "site";
  resource_id: string | null;
  outcome: AuditOutcome;
  error_code: ErrorCode | null;
  metadata_json: string;
};
type LeaseRow = {
  id: string;
  expires_at: number;
  upper_occurred_at: number | null;
  upper_id: string | null;
  upper_rowid: number | null;
  after_occurred_at: number | null;
  after_id: string | null;
  filter_since: number | null;
  filter_action: AuditAction | null;
  filter_resource_id: string | null;
  filter_outcome: AuditOutcome | null;
  filter_limit: number;
};

export class SqliteAuditRepository implements AuditWriter {
  readonly #database: Database.Database;
  readonly #insertStatement: Database.Statement;
  readonly #metrics: MetricsObserver;

  public constructor(
    database: Database.Database,
    metrics: MetricsObserver = NOOP_METRICS,
  ) {
    this.#database = database;
    this.#metrics = metrics;
    this.#insertStatement = database.prepare(`
      INSERT INTO audit_events (
        id, occurred_at, request_id, correlation_id, actor_type, actor_id,
        action, resource_type, resource_id, outcome, error_code, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  public prepareSuccess(input: AuditSuccessInput): PreparedAuditSuccess {
    const validated = auditSuccessInputSchema.parse(input);
    return {
      input: validated,
      metadataJson: JSON.stringify(validated.metadata),
    };
  }
  public insertPreparedSuccess(
    prepared: PreparedAuditSuccess,
    metadataJson = prepared.metadataJson,
  ): void {
    this.#insert(prepared.input, metadataJson);
  }
  public insertSuccess(input: AuditSuccessInput): void {
    this.insertPreparedSuccess(this.prepareSuccess(input));
  }
  public insertAttempt(input: AuditAttemptInput): void {
    const validated = auditAttemptInputSchema.parse(input);
    this.#insert(validated, JSON.stringify(validated.metadata));
  }

  public startSnapshot(
    input: Omit<AuditListFilter, "cursor">,
    now: number,
  ): AuditPage {
    return this.#immediate("auditSnapshotStart", () => {
      this.#expireLeases(now);
      if (this.#cleanupPending()) {
        const nextExpiryAt = this.#latestExpiryAt();
        throw new AuditQueryTemporarilyUnavailableError(
          Math.max(1, (nextExpiryAt ?? now + 1_000) - now),
        );
      }
      const upper = this.#findUpper(input);
      const lease: LeaseRow = {
        id: randomUUID(),
        expires_at: now + AUDIT_SNAPSHOT_LEASE_MS,
        upper_occurred_at: upper?.occurredAt ?? null,
        upper_id: upper?.id ?? null,
        upper_rowid: upper === null ? null : this.#findUpperRowid(input),
        after_occurred_at: null,
        after_id: null,
        filter_since: input.since,
        filter_action: input.action,
        filter_resource_id: input.resourceId,
        filter_outcome: input.outcome,
        filter_limit: input.limit,
      };
      this.#database
        .prepare(
          `
        INSERT INTO audit_snapshot_leases (
          id, created_at, expires_at, upper_occurred_at, upper_id, upper_rowid,
          after_occurred_at, after_id,
          filter_since, filter_action, filter_resource_id, filter_outcome, filter_limit
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        )
        .run(
          lease.id,
          now,
          lease.expires_at,
          lease.upper_occurred_at,
          lease.upper_id,
          lease.upper_rowid,
          null,
          null,
          lease.filter_since,
          lease.filter_action,
          lease.filter_resource_id,
          lease.filter_outcome,
          lease.filter_limit,
        );
      const page = this.#readPage(lease, null);
      if (page.nextCursor === null) {
        this.#database
          .prepare("DELETE FROM audit_snapshot_leases WHERE id = ?")
          .run(lease.id);
      } else {
        const next = decodeTrustedCursor(page.nextCursor);
        this.#setAfter(lease.id, next.after);
      }
      return page;
    });
  }

  public continueSnapshot(
    cursor: AuditCursorV1,
    limit: number,
    now: number,
  ): AuditContinuationResult {
    return this.#immediate("auditSnapshotContinue", () => {
      const lease = this.#lease(cursor.leaseId);
      if (lease === null || lease.expires_at <= now) {
        if (lease !== null) {
          this.#database
            .prepare("DELETE FROM audit_snapshot_leases WHERE id = ?")
            .run(cursor.leaseId);
        }
        return {
          kind: "expired" as const,
          cleanupReady: this.#cleanupReady(),
          nextExpiryAt: this.#nextExpiryAt(),
        };
      }
      if (
        lease.filter_limit !== limit ||
        lease.upper_occurred_at !== cursor.upper.occurredAt ||
        lease.upper_id !== cursor.upper.id ||
        lease.after_occurred_at !== cursor.after?.occurredAt ||
        lease.after_id !== cursor.after?.id
      ) {
        throw new TypeError("Audit cursor does not match its snapshot lease");
      }
      const page = this.#readPage(lease, cursor.after);
      if (page.nextCursor !== null) {
        this.#setAfter(lease.id, decodeTrustedCursor(page.nextCursor).after);
      }
      return { kind: "page" as const, page };
    });
  }

  public finishSnapshot(
    leaseId: string,
    now: number,
  ): { cleanupReady: boolean } {
    return this.#immediate("auditSnapshotFinish", () => {
      this.#database
        .prepare("DELETE FROM audit_snapshot_leases WHERE id = ?")
        .run(leaseId);
      this.#expireLeases(now);
      return { cleanupReady: this.#cleanupReady() };
    });
  }

  public expireSnapshotLeases(now: number): {
    cleanupReady: boolean;
    nextExpiryAt: number | null;
  } {
    return this.#immediate("auditLeaseExpiry", () => {
      this.#expireLeases(now);
      return {
        cleanupReady: this.#cleanupReady(),
        nextExpiryAt: this.#nextExpiryAt(),
      };
    });
  }

  public requestCleanup(cutoff: number, now: number): AuditCleanupDecision {
    return this.#immediate("auditCleanupRequest", () => {
      this.#expireLeases(now);
      const state = this.#database
        .prepare(
          "SELECT pending FROM audit_cleanup_state WHERE singleton_id = 1",
        )
        .get() as { pending: 0 | 1 };
      if (state.pending === 0) {
        this.#database
          .prepare(
            `
          UPDATE audit_cleanup_state SET pending = 1, requested_at = ?, cutoff_at = ?
          WHERE singleton_id = 1
        `,
          )
          .run(now, cutoff);
      }
      const nextExpiryAt = this.#nextExpiryAt();
      return nextExpiryAt === null
        ? { kind: "ready" as const }
        : { kind: "waiting" as const, nextExpiryAt };
    });
  }

  public completeCleanup(now: number): AuditCleanupResult {
    return this.#immediate("auditCleanup", () => {
      this.#expireLeases(now);
      const state = this.#database
        .prepare(
          "SELECT pending, cutoff_at FROM audit_cleanup_state WHERE singleton_id = 1",
        )
        .get() as { pending: 0 | 1; cutoff_at: number | null };
      if (state.pending === 0 || state.cutoff_at === null)
        return { kind: "idle" as const };
      const nextExpiryAt = this.#nextExpiryAt();
      if (nextExpiryAt !== null)
        return { kind: "waiting" as const, nextExpiryAt };
      const deletedCount = this.#database
        .prepare("DELETE FROM audit_events WHERE occurred_at <= ?")
        .run(state.cutoff_at).changes;
      this.#database
        .prepare(
          `
        UPDATE audit_cleanup_state
        SET pending = 0, requested_at = NULL, cutoff_at = NULL
        WHERE singleton_id = 1
      `,
        )
        .run();
      return {
        kind: "completed" as const,
        deletedCount,
        cutoff: state.cutoff_at,
      };
    });
  }

  #insert(input: AuditInput, metadataJson: string): void {
    try {
      this.#insertStatement.run(
        randomUUID(),
        input.occurredAt,
        input.requestId,
        input.correlationId,
        input.actor.type,
        input.actor.id,
        input.action,
        input.resourceType,
        input.resourceId,
        input.outcome,
        input.errorCode,
        metadataJson,
      );
      this.#metrics.auditWriteCompleted(input.action, input.outcome);
    } catch (error: unknown) {
      this.#metrics.auditWriteCompleted(input.action, "failed");
      this.#metrics.auditWriteFailed({
        operation: input.action,
        outcome: input.outcome === "rejected" ? "rejected" : "failed",
      });
      if (typeof error === "object" && error !== null) {
        observedAuditInsertFailures.add(error);
      }
      throw error;
    }
  }

  #immediate<T>(operation: import("../observability/metrics.js").SqliteOperation, work: () => T): T {
    const startedAt = performance.now();
    try {
      const result = this.#database.transaction(work).immediate();
      this.#metrics.sqliteTransactionCompleted({
        operation,
        outcome: "succeeded",
        durationSeconds: (performance.now() - startedAt) / 1_000,
        busy: false,
      });
      return result;
    } catch (error: unknown) {
      const busy =
        error instanceof Error &&
        "code" in error &&
        ((error as Error & { code?: unknown }).code === "SQLITE_BUSY" ||
          (error as Error & { code?: unknown }).code === "SQLITE_LOCKED");
      this.#metrics.sqliteTransactionCompleted({
        operation,
        outcome: "failed",
        durationSeconds: (performance.now() - startedAt) / 1_000,
        busy,
      });
      throw error;
    }
  }

  #findUpper(
    input: Omit<AuditListFilter, "cursor">,
  ): { occurredAt: number; id: string } | null {
    const row = this.#database
      .prepare(
        `
      SELECT occurred_at, id FROM audit_events
      WHERE (? IS NULL OR occurred_at >= ?) AND (? IS NULL OR action = ?)
        AND (? IS NULL OR resource_id = ?) AND (? IS NULL OR outcome = ?)
      ORDER BY occurred_at DESC, id DESC LIMIT 1
    `,
      )
      .get(
        input.since,
        input.since,
        input.action,
        input.action,
        input.resourceId,
        input.resourceId,
        input.outcome,
        input.outcome,
      ) as { occurred_at: number; id: string } | undefined;
    return row === undefined
      ? null
      : { occurredAt: row.occurred_at, id: row.id };
  }

  #findUpperRowid(input: Omit<AuditListFilter, "cursor">): number {
    const row = this.#database
      .prepare(
        `
      SELECT MAX(rowid) AS rowid FROM audit_events
      WHERE (? IS NULL OR occurred_at >= ?) AND (? IS NULL OR action = ?)
        AND (? IS NULL OR resource_id = ?) AND (? IS NULL OR outcome = ?)
    `,
      )
      .get(
        input.since,
        input.since,
        input.action,
        input.action,
        input.resourceId,
        input.resourceId,
        input.outcome,
        input.outcome,
      ) as { rowid: number | null };
    if (row.rowid === null)
      throw new Error("Audit snapshot upper row is missing");
    return row.rowid;
  }

  #readPage(
    lease: LeaseRow,
    after: { occurredAt: number; id: string } | null,
  ): AuditPage {
    if (
      lease.upper_occurred_at === null ||
      lease.upper_id === null ||
      lease.upper_rowid === null
    ) {
      return { events: [], nextCursor: null };
    }
    const rows = this.#database
      .prepare(
        `
      SELECT * FROM audit_events
      WHERE (? IS NULL OR occurred_at >= ?) AND (? IS NULL OR action = ?)
        AND (? IS NULL OR resource_id = ?) AND (? IS NULL OR outcome = ?)
        AND (occurred_at < ? OR (occurred_at = ? AND id <= ?))
        AND rowid <= ?
        AND (? IS NULL OR occurred_at < ? OR (occurred_at = ? AND id < ?))
      ORDER BY occurred_at DESC, id DESC LIMIT ?
    `,
      )
      .all(
        lease.filter_since,
        lease.filter_since,
        lease.filter_action,
        lease.filter_action,
        lease.filter_resource_id,
        lease.filter_resource_id,
        lease.filter_outcome,
        lease.filter_outcome,
        lease.upper_occurred_at,
        lease.upper_occurred_at,
        lease.upper_id,
        lease.upper_rowid,
        after?.occurredAt ?? null,
        after?.occurredAt ?? null,
        after?.occurredAt ?? null,
        after?.id ?? null,
        lease.filter_limit + 1,
      ) as AuditRow[];
    const pageRows = rows.slice(0, lease.filter_limit);
    const last = pageRows.at(-1);
    return {
      events: pageRows.map(mapAuditRow),
      nextCursor:
        rows.length <= lease.filter_limit || last === undefined
          ? null
          : encodeCursor({
              v: 1,
              leaseId: lease.id,
              upper: {
                occurredAt: lease.upper_occurred_at,
                id: lease.upper_id,
              },
              after: { occurredAt: last.occurred_at, id: last.id },
            }),
    };
  }

  #lease(id: string): LeaseRow | null {
    return (
      (this.#database
        .prepare("SELECT * FROM audit_snapshot_leases WHERE id = ?")
        .get(id) as LeaseRow | undefined) ?? null
    );
  }
  #setAfter(id: string, after: AuditCursorV1["after"]): void {
    this.#database
      .prepare(
        `
      UPDATE audit_snapshot_leases SET after_occurred_at = ?, after_id = ? WHERE id = ?
    `,
      )
      .run(after?.occurredAt ?? null, after?.id ?? null, id);
  }
  #expireLeases(now: number): void {
    this.#database
      .prepare("DELETE FROM audit_snapshot_leases WHERE expires_at <= ?")
      .run(now);
  }
  #cleanupPending(): boolean {
    return (
      (
        this.#database
          .prepare(
            "SELECT pending FROM audit_cleanup_state WHERE singleton_id = 1",
          )
          .get() as { pending: 0 | 1 }
      ).pending === 1
    );
  }
  #cleanupReady(): boolean {
    return this.#cleanupPending() && this.#nextExpiryAt() === null;
  }
  #nextExpiryAt(): number | null {
    return (
      this.#database
        .prepare(
          "SELECT MIN(expires_at) AS expires_at FROM audit_snapshot_leases",
        )
        .get() as { expires_at: number | null }
    ).expires_at;
  }
  #latestExpiryAt(): number | null {
    return (
      this.#database
        .prepare(
          "SELECT MAX(expires_at) AS expires_at FROM audit_snapshot_leases",
        )
        .get() as { expires_at: number | null }
    ).expires_at;
  }
}

function encodeCursor(cursor: AuditCursorV1): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeTrustedCursor(value: string): AuditCursorV1 {
  return JSON.parse(
    Buffer.from(value, "base64url").toString("utf8"),
  ) as AuditCursorV1;
}

function mapAuditRow(row: AuditRow): AuditEvent {
  return {
    id: row.id,
    occurredAt: row.occurred_at,
    requestId: row.request_id,
    correlationId: row.correlation_id,
    actor: { type: row.actor_type, id: row.actor_id },
    action: row.action,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    outcome: row.outcome,
    errorCode: row.error_code,
    metadata: JSON.parse(row.metadata_json) as Record<
      string,
      string | number | boolean | null
    >,
  };
}
