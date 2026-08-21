import { randomUUID } from "node:crypto";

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
import { type MetricsObserver } from "../observability/metrics.js";
import { runObservedImmediateTransaction } from "./observed-transaction.js";

export const AUDIT_SNAPSHOT_LEASE_MS = 10 * 60 * 1_000;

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

export interface AuditWriteObserver {
  auditWriteFailed(input: { audit: AuditInput; error: unknown }): void;
}

export const NOOP_AUDIT_WRITE_OBSERVER: AuditWriteObserver = Object.freeze({
  auditWriteFailed() {},
});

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
  readonly #writeObserver: AuditWriteObserver;
  readonly #upperStatements = new Map<number, Database.Statement>();
  readonly #pageStatements = new Map<number, Database.Statement>();

  public constructor(
    database: Database.Database,
    metrics: MetricsObserver,
    writeObserver: AuditWriteObserver,
  ) {
    this.#database = database;
    this.#metrics = metrics;
    this.#writeObserver = writeObserver;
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

  public assertBoundTo(database: Database.Database): void {
    if (this.#database !== database) {
      throw new AuditRepositoryDatabaseMismatchError();
    }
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
        upper_rowid: upper?.rowid ?? null,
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
      try {
        try {
          this.#metrics.auditWriteCompleted(input.action, "failed");
          this.#metrics.auditWriteFailed({
            operation: input.action,
            outcome: input.outcome === "rejected" ? "rejected" : "failed",
          });
        } finally {
          this.#writeObserver.auditWriteFailed({ audit: input, error });
        }
      } finally {
        throw error;
      }
    }
  }

  #immediate<T>(
    operation: import("../observability/metrics.js").SqliteOperation,
    work: () => T,
  ): T {
    return runObservedImmediateTransaction({
      database: this.#database,
      metrics: this.#metrics,
      operation,
      work,
    });
  }

  #findUpper(
    input: Omit<AuditListFilter, "cursor">,
  ): { occurredAt: number; id: string; rowid: number } | null {
    const query = buildAuditUpperQuery(input);
    let statement = this.#upperStatements.get(query.cacheKey);
    if (statement === undefined) {
      statement = this.#database.prepare(query.sql);
      this.#upperStatements.set(query.cacheKey, statement);
    }
    const row = statement.get(...query.parameters) as
      { occurred_at: number; id: string; upper_rowid: number } | undefined;
    return row === undefined
      ? null
      : {
          occurredAt: row.occurred_at,
          id: row.id,
          rowid: row.upper_rowid,
        };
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
    const filter = auditFilterFromLease(lease);
    const key = auditFilterKey(filter);
    let statement = this.#pageStatements.get(key);
    if (statement === undefined) {
      statement = this.#database.prepare(`
      SELECT * FROM audit_events
      WHERE ${auditFilterWhereClauseForKey(key)}
        AND (occurred_at < ? OR (occurred_at = ? AND id <= ?))
        AND rowid <= ?
        AND (? IS NULL OR occurred_at < ? OR (occurred_at = ? AND id < ?))
      ORDER BY occurred_at DESC, id DESC LIMIT ?
    `);
      this.#pageStatements.set(key, statement);
    }
    const rows = statement.all(
      ...auditFilterValues(filter, key),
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

export class AuditRepositoryDatabaseMismatchError extends Error {
  public constructor() {
    super(
      "Site and Audit repositories must share the same database connection",
    );
    this.name = "AuditRepositoryDatabaseMismatchError";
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

const FILTER_SINCE = 1;
const FILTER_ACTION = 2;
const FILTER_RESOURCE = 4;
const FILTER_OUTCOME = 8;

type AuditPredicateFilter = Pick<
  AuditListFilter,
  "since" | "action" | "resourceId" | "outcome"
>;

function auditFilterKey(input: AuditPredicateFilter): number {
  return (
    (input.since === null ? 0 : FILTER_SINCE) |
    (input.action === null ? 0 : FILTER_ACTION) |
    (input.resourceId === null ? 0 : FILTER_RESOURCE) |
    (input.outcome === null ? 0 : FILTER_OUTCOME)
  );
}

export function buildAuditUpperQuery(input: AuditPredicateFilter): Readonly<{
  cacheKey: number;
  sql: string;
  parameters: readonly (number | string)[];
}> {
  const cacheKey = auditFilterKey(input);
  const where = auditFilterWhereClauseForKey(cacheKey);
  const values = auditFilterValues(input, cacheKey);
  return {
    cacheKey,
    sql: `
      SELECT occurred_at, id,
        (SELECT MAX(rowid) FROM audit_events) AS upper_rowid
      FROM audit_events
      WHERE ${where}
      ORDER BY occurred_at DESC, id DESC LIMIT 1
    `,
    parameters: values,
  };
}

function auditFilterWhereClauseForKey(key: number): string {
  const predicates: string[] = [];
  if ((key & FILTER_SINCE) !== 0) predicates.push("occurred_at >= ?");
  if ((key & FILTER_ACTION) !== 0) predicates.push("action = ?");
  if ((key & FILTER_RESOURCE) !== 0) predicates.push("resource_id = ?");
  if ((key & FILTER_OUTCOME) !== 0) predicates.push("outcome = ?");
  return predicates.length === 0 ? "1 = 1" : predicates.join(" AND ");
}

function auditFilterValues(
  input: AuditPredicateFilter,
  key: number,
): Array<number | string> {
  const values: Array<number | string> = [];
  if ((key & FILTER_SINCE) !== 0 && input.since !== null)
    values.push(input.since);
  if ((key & FILTER_ACTION) !== 0 && input.action !== null)
    values.push(input.action);
  if ((key & FILTER_RESOURCE) !== 0 && input.resourceId !== null)
    values.push(input.resourceId);
  if ((key & FILTER_OUTCOME) !== 0 && input.outcome !== null)
    values.push(input.outcome);
  return values;
}

function auditFilterFromLease(
  lease: LeaseRow,
): Omit<AuditListFilter, "cursor"> {
  return {
    since: lease.filter_since,
    action: lease.filter_action,
    resourceId: lease.filter_resource_id,
    outcome: lease.filter_outcome,
    limit: lease.filter_limit,
  };
}
