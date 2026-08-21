import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../../src/repositories/database.js";
import {
  AuditRepositoryDatabaseMismatchError,
  buildAuditUpperQuery,
  NOOP_AUDIT_WRITE_OBSERVER,
  SqliteAuditRepository,
} from "../../src/repositories/audit-repository.js";
import { SqliteSiteRepository } from "../../src/repositories/site-repository.js";
import {
  ApplicationMetrics,
  NOOP_METRICS,
  type MetricsObserver,
} from "../../src/observability/metrics.js";
import {
  AuditAttemptObserver,
  createAuditAttemptToken,
  StructuredAuditWriteObserver,
} from "../../src/services/audit-attempt-observer.js";

const SITE_ID = "11111111-1111-4111-8111-111111111111";
const DEPLOYMENT_ID = "22222222-2222-4222-8222-222222222222";
const CORRELATION_ID = "33333333-3333-4333-8333-333333333333";
const OCCURRED_AT = Date.parse("2026-08-21T00:00:00.000Z");
const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations/", import.meta.url),
);
const databases: Array<{ database: Database.Database; directory: string }> = [];

afterEach(() => {
  for (const entry of databases.splice(0)) {
    if (entry.database.open) entry.database.close();
    rmSync(entry.directory, { recursive: true, force: true });
  }
});

describe("SqliteAuditRepository", () => {
  it("binds a Site repository to the same SQLite connection", () => {
    const { database } = createDatabase();
    const auditRepository = createAuditRepository(database);

    expect(
      new SqliteSiteRepository(database, NOOP_METRICS, auditRepository).list(),
    ).toEqual([]);
  });

  it("rejects an Audit writer from a different SQLite connection immediately", () => {
    const { database, directory } = createDatabase();
    const secondDatabase = openDatabase({
      databasePath: join(directory, "app.sqlite"),
      migrationsDirectory,
    });
    databases.push({ database: secondDatabase, directory });

    expect(
      () =>
        new SqliteSiteRepository(
          secondDatabase,
          NOOP_METRICS,
          createAuditRepository(database),
        ),
    ).toThrowError(new AuditRepositoryDatabaseMismatchError());
    expect(
      secondDatabase.prepare("SELECT COUNT(*) AS count FROM sites").get(),
    ).toEqual({ count: 0 });
  });

  it("persists a validated success through the public writer contract", () => {
    const { database } = createDatabase();
    const repository = createAuditRepository(database);

    repository.insertSuccess(createdAudit());

    expect(
      database
        .prepare("SELECT action, outcome, error_code FROM audit_events")
        .get(),
    ).toEqual({
      action: "site.created",
      outcome: "succeeded",
      error_code: null,
    });
  });

  it("persists a closed rejected event with its explicit operation identity", () => {
    const { database } = createDatabase();
    const repository = createAuditRepository(database);

    repository.insertAttempt({
      ...identity(),
      action: "site.deleted",
      outcome: "rejected",
      errorCode: "SYSTEM_SITE_IMMUTABLE",
      resourceType: "site",
      resourceId: SITE_ID,
      metadata: { siteId: SITE_ID, isSystem: true },
    });

    expect(
      database
        .prepare(
          `
      SELECT occurred_at, correlation_id, actor_type, action, resource_id,
             outcome, error_code, metadata_json
      FROM audit_events
    `,
        )
        .get(),
    ).toEqual({
      occurred_at: OCCURRED_AT,
      correlation_id: CORRELATION_ID,
      actor_type: "anonymous",
      action: "site.deleted",
      resource_id: SITE_ID,
      outcome: "rejected",
      error_code: "SYSTEM_SITE_IMMUTABLE",
      metadata_json: JSON.stringify({ siteId: SITE_ID, isSystem: true }),
    });
  });

  it("rolls back site metadata and counts a failed success Audit insert once", async () => {
    const { database } = createDatabase();
    const metrics = new ApplicationMetrics();
    const repository = createSiteRepository(database, metrics);
    database.exec(`
      CREATE TRIGGER reject_site_created_audit
      BEFORE INSERT ON audit_events
      WHEN NEW.action = 'site.created'
      BEGIN
        SELECT RAISE(ABORT, 'injected audit failure');
      END
    `);

    expect(() =>
      repository.createWithInitialDeployment(initialSite(), createdAudit()),
    ).toThrowError(
      expect.objectContaining({
        name: "SqliteError",
        code: "SQLITE_CONSTRAINT_TRIGGER",
        message: "injected audit failure",
      }),
    );
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM sites").get(),
    ).toEqual({ count: 0 });
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM deployments").get(),
    ).toEqual({ count: 0 });
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM audit_events").get(),
    ).toEqual({ count: 0 });
    const text = await metrics.registry.metrics();
    expect(text).toContain(
      'page_audit_writes_total{operation="site.created",outcome="failed"} 1',
    );
    expect(text).toContain(
      'page_audit_write_failures_total{operation="site.created",outcome="failed"} 1',
    );
  });

  it("counts a best-effort insert failure once across repository and observer", async () => {
    const { database, directory } = createDatabase();
    const metrics = new ApplicationMetrics();
    const events: unknown[] = [];
    const writeObserver = new StructuredAuditWriteObserver(
      { write: (event) => events.push(event) },
      { appRoot: directory },
    );
    const repository = new SqliteAuditRepository(
      database,
      metrics,
      writeObserver,
    );
    database.exec(`
      CREATE TRIGGER reject_site_deleted_audit
      BEFORE INSERT ON audit_events
      WHEN NEW.action = 'site.deleted'
      BEGIN SELECT RAISE(ABORT, 'injected attempt failure'); END
    `);
    const observer = new AuditAttemptObserver(repository);

    observer.recordOnce(createAuditAttemptToken(), {
      ...identity(),
      action: "site.deleted",
      outcome: "rejected",
      errorCode: "SYSTEM_SITE_IMMUTABLE",
      resourceType: "site",
      resourceId: SITE_ID,
      metadata: { siteId: SITE_ID, isSystem: true },
    });

    const text = await metrics.registry.metrics();
    expect(text).toContain(
      'page_audit_writes_total{operation="site.deleted",outcome="failed"} 1',
    );
    expect(text).toContain(
      'page_audit_write_failures_total{operation="site.deleted",outcome="rejected"} 1',
    );
    expect(text.match(/page_audit_write_failures_total\{/gu)).toHaveLength(1);
    expect(events).toEqual([
      expect.objectContaining({ event: "audit.write.failed" }),
    ]);
  });

  it("preserves the SQLite error when the write-failure observer also throws", () => {
    const { database } = createDatabase();
    const repository = new SqliteAuditRepository(database, NOOP_METRICS, {
      auditWriteFailed() {
        throw new Error("observer unavailable");
      },
    });
    database.exec(`
      CREATE TRIGGER reject_site_deleted_audit_with_observer_failure
      BEFORE INSERT ON audit_events
      WHEN NEW.action = 'site.deleted'
      BEGIN SELECT RAISE(ABORT, 'original SQLite failure'); END
    `);

    expect(() =>
      repository.insertSuccess(deletedAudit(OCCURRED_AT, 1)),
    ).toThrowError(
      expect.objectContaining({
        name: "SqliteError",
        code: "SQLITE_CONSTRAINT_TRIGGER",
        message: "original SQLite failure",
      }),
    );
  });

  it("reports a rolled-back success insert once when the failed attempt insert succeeds", async () => {
    const { database, directory } = createDatabase();
    const metrics = new ApplicationMetrics();
    const events: unknown[] = [];
    const writeObserver = new StructuredAuditWriteObserver(
      { write: (event) => events.push(event) },
      { appRoot: directory },
    );
    const auditRepository = new SqliteAuditRepository(
      database,
      metrics,
      writeObserver,
    );
    const siteRepository = new SqliteSiteRepository(
      database,
      metrics,
      auditRepository,
    );
    const attempts = new AuditAttemptObserver(auditRepository);
    database.exec(`
      CREATE TRIGGER reject_site_created_success_audit
      BEFORE INSERT ON audit_events
      WHEN NEW.action = 'site.created' AND NEW.outcome = 'succeeded'
      BEGIN SELECT RAISE(ABORT, 'injected success audit failure'); END
    `);

    expect(() =>
      siteRepository.createWithInitialDeployment(initialSite(), createdAudit()),
    ).toThrow(/injected success audit failure/);
    attempts.recordOnce(createAuditAttemptToken(), {
      ...identity(),
      action: "site.created",
      outcome: "failed",
      errorCode: "INTERNAL_ERROR",
      resourceType: "site",
      resourceId: SITE_ID,
      metadata: { siteId: SITE_ID, isSystem: false },
    });

    expect(database.prepare("SELECT outcome FROM audit_events").all()).toEqual([
      { outcome: "failed" },
    ]);
    expect(events).toEqual([
      expect.objectContaining({
        event: "audit.write.failed",
        operation: "site.created",
      }),
    ]);
    const text = await metrics.registry.metrics();
    expect(text).toContain(
      'page_audit_write_failures_total{operation="site.created",outcome="failed"} 1',
    );
  });

  it("reports each physical write once when both success and failed-attempt inserts fail", async () => {
    const { database, directory } = createDatabase();
    const metrics = new ApplicationMetrics();
    const events: unknown[] = [];
    const writeObserver = new StructuredAuditWriteObserver(
      { write: (event) => events.push(event) },
      { appRoot: directory },
    );
    const auditRepository = new SqliteAuditRepository(
      database,
      metrics,
      writeObserver,
    );
    const siteRepository = new SqliteSiteRepository(
      database,
      metrics,
      auditRepository,
    );
    const attempts = new AuditAttemptObserver(auditRepository);
    database.exec(`
      CREATE TRIGGER reject_all_site_created_audit
      BEFORE INSERT ON audit_events
      WHEN NEW.action = 'site.created'
      BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END
    `);

    expect(() =>
      siteRepository.createWithInitialDeployment(initialSite(), createdAudit()),
    ).toThrow(/injected audit failure/);
    attempts.recordOnce(createAuditAttemptToken(), {
      ...identity(),
      action: "site.created",
      outcome: "failed",
      errorCode: "INTERNAL_ERROR",
      resourceType: "site",
      resourceId: SITE_ID,
      metadata: { siteId: SITE_ID, isSystem: false },
    });

    expect(events).toEqual([
      expect.objectContaining({ event: "audit.write.failed" }),
      expect.objectContaining({ event: "audit.write.failed" }),
    ]);
    const text = await metrics.registry.metrics();
    expect(text).toContain(
      'page_audit_writes_total{operation="site.created",outcome="failed"} 2',
    );
    expect(text).toContain(
      'page_audit_write_failures_total{operation="site.created",outcome="failed"} 2',
    );
  });

  it("records a real SQLite busy transaction against its fixed operation label", async () => {
    const { database, directory } = createDatabase();
    const competing = new Database(join(directory, "app.sqlite"));
    competing.pragma("busy_timeout = 1");
    const metrics = new ApplicationMetrics();
    const repository = createAuditRepository(competing, metrics);
    database.exec("BEGIN IMMEDIATE");
    try {
      expect(() =>
        repository.startSnapshot(
          {
            since: null,
            action: null,
            resourceId: null,
            outcome: null,
            limit: 100,
          },
          OCCURRED_AT,
        ),
      ).toThrowError(expect.objectContaining({ code: "SQLITE_BUSY" }));
    } finally {
      database.exec("ROLLBACK");
      competing.close();
    }
    const text = await metrics.registry.metrics();
    expect(text).toContain(
      'page_sqlite_busy_total{operation="auditSnapshotStart"} 1',
    );
    expect(text).toContain(
      'page_sqlite_transaction_duration_seconds_count{operation="auditSnapshotStart",outcome="failed"} 1',
    );
  });

  it("keeps Audit history after the audited site is deleted", () => {
    const { database } = createDatabase();
    const repository = createSiteRepository(database);
    repository.createWithInitialDeployment(initialSite(), createdAudit());

    expect(
      repository.delete(SITE_ID, {
        ...identity(),
        action: "site.deleted",
        outcome: "succeeded",
        errorCode: null,
        resourceType: "site",
        resourceId: SITE_ID,
        metadata: { siteId: SITE_ID, isSystem: false },
      }),
    ).toEqual({ kind: "deleted" });

    expect(
      database.prepare("SELECT action FROM audit_events ORDER BY rowid").all(),
    ).toEqual([{ action: "site.created" }, { action: "site.deleted" }]);
  });

  it("rejects metadata larger than 4096 UTF-8 bytes at the SQLite boundary", () => {
    const { database } = createDatabase();
    const oversizedJson = JSON.stringify({ value: "界".repeat(1_365) });
    expect(Buffer.byteLength(oversizedJson, "utf8")).toBeGreaterThan(4096);

    expect(() =>
      database
        .prepare(
          `
      INSERT INTO audit_events (
        id, occurred_at, request_id, correlation_id, actor_type, actor_id,
        action, resource_type, resource_id, outcome, error_code, metadata_json
      ) VALUES (?, ?, NULL, ?, 'anonymous', NULL, 'site.deleted', 'site', ?,
                'succeeded', NULL, ?)
    `,
        )
        .run(
          "44444444-4444-4444-8444-444444444444",
          OCCURRED_AT,
          CORRELATION_ID,
          SITE_ID,
          oversizedJson,
        ),
    ).toThrow(/CHECK constraint failed/);
  });

  it("keeps a stable one-time snapshot across pages when a same-millisecond event is inserted", () => {
    const { database } = createDatabase();
    const repository = createAuditRepository(database);
    for (let index = 0; index < 3; index += 1) {
      repository.insertSuccess(deletedAudit(OCCURRED_AT, index));
    }
    const initialIds = (
      database.prepare("SELECT id FROM audit_events").all() as Array<{
        id: string;
      }>
    )
      .map(({ id }) => id)
      .sort();

    const first = repository.startSnapshot(
      { since: null, action: null, resourceId: null, outcome: null, limit: 1 },
      OCCURRED_AT + 1,
    );
    expect(first.events).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();

    repository.insertSuccess(deletedAudit(OCCURRED_AT, 99));
    const second = repository.continueSnapshot(
      decodeCursor(first.nextCursor!),
      1,
      OCCURRED_AT + 2,
    );
    expect(second.kind).toBe("page");
    if (second.kind !== "page")
      throw new Error("Expected second snapshot page");
    const third = repository.continueSnapshot(
      decodeCursor(second.page.nextCursor!),
      1,
      OCCURRED_AT + 3,
    );
    expect(third).toMatchObject({ kind: "page", page: { nextCursor: null } });
    if (third.kind !== "page")
      throw new Error("Expected terminal snapshot page");

    const snapshotIds = [first, second.page, third.page]
      .flatMap((page) => page.events)
      .map((event) => event.id)
      .sort();
    expect(snapshotIds).toEqual(initialIds);
  });

  it("rejects a cursor whose continuation boundary was modified by the caller", () => {
    const { database } = createDatabase();
    const repository = createAuditRepository(database);
    repository.insertSuccess(deletedAudit(OCCURRED_AT, 1));
    repository.insertSuccess(deletedAudit(OCCURRED_AT - 1, 2));
    const first = repository.startSnapshot(
      { since: null, action: null, resourceId: null, outcome: null, limit: 1 },
      OCCURRED_AT + 1,
    );
    const cursor = decodeCursor(first.nextCursor!);

    expect(() =>
      repository.continueSnapshot(
        {
          ...cursor,
          after: {
            ...cursor.after!,
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          },
        },
        1,
        OCCURRED_AT + 2,
      ),
    ).toThrow(/does not match/);
  });

  it("continues a persisted snapshot from a separate SQLite connection", () => {
    const { database, directory } = createDatabase();
    const firstRepository = createAuditRepository(database);
    firstRepository.insertSuccess(deletedAudit(OCCURRED_AT, 1));
    firstRepository.insertSuccess(deletedAudit(OCCURRED_AT - 1, 2));
    const first = firstRepository.startSnapshot(
      { since: null, action: null, resourceId: null, outcome: null, limit: 1 },
      OCCURRED_AT + 1,
    );

    const secondDatabase = openDatabase({
      databasePath: join(directory, "app.sqlite"),
      migrationsDirectory,
    });
    databases.push({ database: secondDatabase, directory });
    const continuation = createAuditRepository(secondDatabase).continueSnapshot(
      decodeCursor(first.nextCursor!),
      1,
      OCCURRED_AT + 2,
    );

    expect(continuation).toMatchObject({
      kind: "page",
      page: { events: [{ occurredAt: OCCURRED_AT - 1 }], nextCursor: null },
    });
  });

  it("deletes the exact cutoff boundary and never creates an Audit cleanup event", () => {
    const { database } = createDatabase();
    const repository = createAuditRepository(database);
    repository.insertSuccess(deletedAudit(OCCURRED_AT - 1, 1));
    repository.insertSuccess(deletedAudit(OCCURRED_AT, 2));
    repository.insertSuccess(deletedAudit(OCCURRED_AT + 1, 3));

    expect(repository.requestCleanup(OCCURRED_AT, OCCURRED_AT + 10)).toEqual({
      kind: "ready",
    });
    expect(repository.completeCleanup(OCCURRED_AT + 10)).toEqual({
      kind: "completed",
      deletedCount: 2,
      cutoff: OCCURRED_AT,
    });
    expect(
      database.prepare("SELECT occurred_at, action FROM audit_events").all(),
    ).toEqual([{ occurred_at: OCCURRED_AT + 1, action: "site.deleted" }]);
  });

  it("returns an empty terminal page without leaving a lease", () => {
    const { database } = createDatabase();
    const repository = createAuditRepository(database);

    expect(
      repository.startSnapshot(
        {
          since: null,
          action: null,
          resourceId: null,
          outcome: null,
          limit: 100,
        },
        OCCURRED_AT,
      ),
    ).toEqual({ events: [], nextCursor: null });
    expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM audit_snapshot_leases")
        .get(),
    ).toEqual({ count: 0 });
    expect(repository.completeCleanup(OCCURRED_AT)).toEqual({ kind: "idle" });
  });

  it("applies every persisted first-page filter", () => {
    const { database } = createDatabase();
    const repository = createAuditRepository(database);
    repository.insertSuccess(deletedAudit(OCCURRED_AT, 1));
    repository.insertAttempt({
      ...identity(),
      occurredAt: OCCURRED_AT + 1,
      action: "site.deleted",
      outcome: "failed",
      errorCode: "INTERNAL_ERROR",
      resourceType: "site",
      resourceId: SITE_ID,
      metadata: { siteId: SITE_ID, isSystem: false },
    });

    const page = repository.startSnapshot(
      {
        since: OCCURRED_AT + 1,
        action: "site.deleted",
        resourceId: SITE_ID,
        outcome: "failed",
        limit: 100,
      },
      OCCURRED_AT + 2,
    );
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({
      occurredAt: OCCURRED_AT + 1,
      outcome: "failed",
      errorCode: "INTERNAL_ERROR",
    });
  });

  it.each([
    [
      "resource_id",
      { since: null, action: null, resourceId: SITE_ID, outcome: null },
      "audit_events_resource_order",
    ],
    [
      "action",
      {
        since: null,
        action: "site.deleted" as const,
        resourceId: null,
        outcome: null,
      },
      "audit_events_action_order",
    ],
    [
      "outcome",
      {
        since: null,
        action: null,
        resourceId: null,
        outcome: "failed" as const,
      },
      "audit_events_outcome_order",
    ],
  ] as const)(
    "uses the %s Audit index when it is the only optional filter",
    (_column, filter, expectedIndex) => {
      const { database } = createDatabase();
      const query = buildAuditUpperQuery(filter);
      const plan = database
        .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
        .all(...query.parameters) as Array<{ detail: string }>;

      expect(plan.map((row) => row.detail).join("\n")).toMatch(
        new RegExp(
          `SEARCH audit_events USING (?:COVERING )?INDEX ${expectedIndex}`,
          "u",
        ),
      );
    },
  );

  it("blocks first pages while cleanup is pending and reports the longest active lease", () => {
    const { database } = createDatabase();
    const repository = createAuditRepository(database);
    repository.insertSuccess(deletedAudit(OCCURRED_AT, 1));
    repository.insertSuccess(deletedAudit(OCCURRED_AT - 1, 2));
    repository.startSnapshot(
      { since: null, action: null, resourceId: null, outcome: null, limit: 1 },
      OCCURRED_AT,
    );
    expect(
      repository.requestCleanup(OCCURRED_AT - 1, OCCURRED_AT),
    ).toMatchObject({
      kind: "waiting",
      nextExpiryAt: OCCURRED_AT + 10 * 60 * 1_000,
    });

    expect(() =>
      repository.startSnapshot(
        {
          since: null,
          action: null,
          resourceId: null,
          outcome: null,
          limit: 1,
        },
        OCCURRED_AT + 1,
      ),
    ).toThrowError(
      expect.objectContaining({ retryAfterMs: 10 * 60 * 1_000 - 1 }),
    );
    expect(repository.completeCleanup(OCCURRED_AT + 1)).toEqual({
      kind: "waiting",
      nextExpiryAt: OCCURRED_AT + 10 * 60 * 1_000,
    });
    expect(cleanupState(database)).toMatchObject({ pending: 1 });
  });

  it("expires both persisted and unknown continuation leases without returning data", () => {
    const { database } = createDatabase();
    const repository = createAuditRepository(database);
    repository.insertSuccess(deletedAudit(OCCURRED_AT, 1));
    repository.insertSuccess(deletedAudit(OCCURRED_AT - 1, 2));
    const first = repository.startSnapshot(
      { since: null, action: null, resourceId: null, outcome: null, limit: 1 },
      OCCURRED_AT,
    );
    repository.requestCleanup(OCCURRED_AT - 2, OCCURRED_AT);
    expect(
      repository.continueSnapshot(
        decodeCursor(first.nextCursor!),
        1,
        OCCURRED_AT + 10 * 60 * 1_000,
      ),
    ).toEqual({ kind: "expired", cleanupReady: true, nextExpiryAt: null });
    expect(
      repository.continueSnapshot(
        {
          v: 1,
          leaseId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          upper: { occurredAt: OCCURRED_AT, id: SITE_ID },
          after: null,
        },
        1,
        OCCURRED_AT,
      ),
    ).toEqual({ kind: "expired", cleanupReady: true, nextExpiryAt: null });
  });
});

function createDatabase(): { database: Database.Database; directory: string } {
  const directory = mkdtempSync(join(tmpdir(), "audit-repository-"));
  const database = openDatabase({
    databasePath: join(directory, "app.sqlite"),
    migrationsDirectory,
  });
  const entry = { database, directory };
  databases.push(entry);
  return entry;
}

function createAuditRepository(
  database: Database.Database,
  metrics: MetricsObserver = NOOP_METRICS,
): SqliteAuditRepository {
  return new SqliteAuditRepository(
    database,
    metrics,
    NOOP_AUDIT_WRITE_OBSERVER,
  );
}

function createSiteRepository(
  database: Database.Database,
  metrics: MetricsObserver = NOOP_METRICS,
): SqliteSiteRepository {
  return new SqliteSiteRepository(
    database,
    metrics,
    createAuditRepository(database, metrics),
  );
}

function identity() {
  return {
    occurredAt: OCCURRED_AT,
    requestId: "req-1",
    correlationId: CORRELATION_ID,
    actor: { type: "anonymous" as const, id: null },
  };
}

function initialSite() {
  const timestamp = "2026-08-21T00:00:00.000Z";
  return {
    siteId: SITE_ID,
    name: "Audit test",
    slug: "audit-test",
    isSystem: false,
    deploymentId: DEPLOYMENT_ID,
    label: null,
    sourceKind: "html" as const,
    sourceFilename: "index.html",
    fileCount: 1,
    totalBytes: 10,
    createdAt: timestamp,
    updatedAt: timestamp,
    retentionPolicy: { mode: "finite" as const, days: 14 },
  };
}

function createdAudit() {
  return {
    ...identity(),
    action: "site.created" as const,
    outcome: "succeeded" as const,
    errorCode: null,
    resourceType: "site" as const,
    resourceId: SITE_ID,
    metadata: {
      siteId: SITE_ID,
      deploymentId: DEPLOYMENT_ID,
      version: 1,
      isSystem: false,
    },
  };
}

function deletedAudit(occurredAt: number, _version: number) {
  return {
    ...identity(),
    occurredAt,
    action: "site.deleted" as const,
    outcome: "succeeded" as const,
    errorCode: null,
    resourceType: "site" as const,
    resourceId: SITE_ID,
    metadata: { siteId: SITE_ID, isSystem: false },
  };
}

function decodeCursor(value: string) {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as {
    v: 1;
    leaseId: string;
    upper: { occurredAt: number; id: string };
    after: { occurredAt: number; id: string } | null;
  };
}

function cleanupState(database: Database.Database) {
  return database
    .prepare(
      "SELECT pending, cutoff_at FROM audit_cleanup_state WHERE singleton_id = 1",
    )
    .get() as { pending: 0 | 1; cutoff_at: number | null };
}
