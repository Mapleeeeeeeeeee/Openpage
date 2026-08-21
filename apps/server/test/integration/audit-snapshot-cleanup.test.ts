import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { auditListQuerySchema } from "@static-html-publishing/contracts";
import type Database from "better-sqlite3";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { DomainError } from "../../src/domain/errors.js";
import {
  registerSiteController,
  type SiteControllerOptions,
} from "../../src/controllers/site-controller.js";
import { openDatabase } from "../../src/repositories/database.js";
import {
  AUDIT_SNAPSHOT_LEASE_MS,
  AuditQueryTemporarilyUnavailableError,
  NOOP_AUDIT_WRITE_OBSERVER,
  SqliteAuditRepository,
  type AuditCursorV1,
} from "../../src/repositories/audit-repository.js";
import { SqliteSiteRepository } from "../../src/repositories/site-repository.js";
import {
  AUDIT_CLEANUP_INTERVAL_MS,
  AuditCleanupScheduler,
  type AuditCleanupTimer,
} from "../../src/services/audit-cleanup-scheduler.js";
import { AuditQueryService } from "../../src/services/audit-query-service.js";
import { InProcessDataMutationCoordinator } from "../../src/services/data-mutation-coordinator.js";
import { NOOP_METRICS } from "../../src/observability/metrics.js";

const NOW = Date.parse("2026-08-21T00:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;
const SITE_ID = "11111111-1111-4111-8111-111111111111";
const DEPLOYMENT_ID = "22222222-2222-4222-8222-222222222222";
const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations/", import.meta.url),
);
const databases: Database.Database[] = [];
const directories = new Set<string>();

afterEach(() => {
  for (const database of databases.splice(0)) {
    if (database.open) database.close();
  }
  for (const directory of directories) {
    rmSync(directory, { recursive: true, force: true });
  }
  directories.clear();
});

describe("Audit snapshot and cleanup integration", () => {
  it("uses persisted snapshot membership so later same-ms and backdated rows never enter continuation pages", () => {
    const { database, audit } = createDatabase();
    const initial = [
      ["80000000-0000-4000-8000-000000000000", NOW],
      ["70000000-0000-4000-8000-000000000000", NOW - 1],
      ["60000000-0000-4000-8000-000000000000", NOW - 2],
    ] as const;
    for (const [id, occurredAt] of initial)
      insertAudit(database, id, occurredAt);

    const first = audit.startSnapshot(emptyFilter(1), NOW + 1);
    expect(first.events.map(({ id }) => id)).toEqual([initial[0][0]]);
    insertAudit(database, "ffffffff-ffff-4fff-8fff-ffffffffffff", NOW);
    insertAudit(database, "00000000-0000-4000-8000-000000000000", NOW);
    insertAudit(database, "50000000-0000-4000-8000-000000000000", NOW - 100);

    const snapshotIds = [...first.events.map(({ id }) => id)];
    let cursor = decodeCursor(first.nextCursor!);
    while (true) {
      const result = audit.continueSnapshot(cursor, 1, NOW + 2);
      expect(result.kind).toBe("page");
      if (result.kind !== "page")
        throw new Error("Snapshot expired unexpectedly");
      snapshotIds.push(...result.page.events.map(({ id }) => id));
      if (result.page.nextCursor === null) {
        audit.finishSnapshot(cursor.leaseId, NOW + 2);
        break;
      }
      cursor = decodeCursor(result.page.nextCursor);
    }

    expect(snapshotIds).toEqual(initial.map(([id]) => id));
    expect(rowCount(database, "audit_events")).toBe(6);
  });

  it("persists each first-page filter and excludes rows that violate only since, action, resource, or outcome", () => {
    const { database, audit } = createDatabase();
    const since = NOW - 100;
    const otherSiteId = "99999999-9999-4999-8999-999999999999";
    insertAudit(database, "90000000-0000-4000-8000-000000000000", NOW);
    insertAudit(database, "80000000-0000-4000-8000-000000000000", NOW - 10, {
      action: "site.created",
    });
    insertAudit(database, "70000000-0000-4000-8000-000000000000", NOW - 20, {
      resourceId: otherSiteId,
    });
    insertAudit(database, "60000000-0000-4000-8000-000000000000", NOW - 30, {
      outcome: "failed",
    });
    insertAudit(database, "50000000-0000-4000-8000-000000000000", NOW - 50);
    insertAudit(database, "40000000-0000-4000-8000-000000000000", since - 1);

    const first = audit.startSnapshot(
      {
        since,
        action: "site.deleted",
        resourceId: SITE_ID,
        outcome: "succeeded",
        limit: 1,
      },
      NOW + 1,
    );
    expect(first.events.map(({ id }) => id)).toEqual([
      "90000000-0000-4000-8000-000000000000",
    ]);
    expect(
      database
        .prepare(
          `
            SELECT filter_since, filter_action, filter_resource_id, filter_outcome
            FROM audit_snapshot_leases
          `,
        )
        .get(),
    ).toEqual({
      filter_since: since,
      filter_action: "site.deleted",
      filter_resource_id: SITE_ID,
      filter_outcome: "succeeded",
    });

    const cursor = decodeCursor(first.nextCursor!);
    const continuation = audit.continueSnapshot(cursor, 1, NOW + 2);
    expect(continuation).toMatchObject({
      kind: "page",
      page: {
        events: [{ id: "50000000-0000-4000-8000-000000000000" }],
        nextCursor: null,
      },
    });
  });

  it("treats the database lease as authority for upper, after, limit, and original filters", async () => {
    const { database, audit } = createDatabase();
    insertAudit(database, "80000000-0000-4000-8000-000000000000", NOW);
    insertAudit(database, "70000000-0000-4000-8000-000000000000", NOW - 1);
    insertAudit(database, "60000000-0000-4000-8000-000000000000", NOW - 2);
    const wakeup = { requestRunNow() {} };
    const service = new AuditQueryService(audit, wakeup, () => NOW + 1);
    const app = await createAuditHttpApp(service);

    const upperPage = audit.startSnapshot(emptyFilter(1), NOW);
    const upper = decodeCursor(upperPage.nextCursor!);
    expectInvalidCursor(service, {
      ...upper,
      upper: { ...upper.upper, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });
    await expectInvalidHttpCursor(app, {
      ...upper,
      upper: { ...upper.upper, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });

    const afterPage = audit.startSnapshot(emptyFilter(1), NOW);
    const after = decodeCursor(afterPage.nextCursor!);
    expectInvalidCursor(service, {
      ...after,
      after: { ...after.after!, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });
    await expectInvalidHttpCursor(app, {
      ...after,
      after: { ...after.after!, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });

    const limitPage = audit.startSnapshot(emptyFilter(1), NOW);
    const limitCursor = decodeCursor(limitPage.nextCursor!);
    expect(() =>
      service.list({ cursor: encodeCursor(limitCursor), limit: 2 }),
    ).toThrowError(
      expect.objectContaining<Partial<DomainError>>({
        code: "INVALID_INPUT",
      }),
    );
    await expectInvalidHttpCursor(app, limitCursor, 2);
    expect(
      auditListQuerySchema.safeParse({
        cursor: encodeCursor(limitCursor),
        resource: SITE_ID,
      }).success,
    ).toBe(false);
    assertInvalidResponse(
      await app.inject({
        method: "GET",
        url: `/api/audit/events?cursor=${encodeURIComponent(
          encodeCursor(limitCursor),
        )}&resource=${SITE_ID}&limit=1`,
      }),
      "Request input is invalid",
    );
    expect(rowCount(database, "audit_snapshot_leases")).toBe(3);
    await app.close();
  });

  it("blocks only new snapshots while an existing cursor, another SQLite writer, and the mutation coordinator keep progressing", async () => {
    const { database, directory, audit } = createDatabase();
    const siteRepository = createSiteRepository(database);
    createSite(siteRepository);
    insertAudit(database, "70000000-0000-4000-8000-000000000000", NOW - 1);
    const first = audit.startSnapshot(emptyFilter(1), NOW);
    const cursor = decodeCursor(first.nextCursor!);
    expect(audit.requestCleanup(NOW, NOW)).toMatchObject({ kind: "waiting" });
    expect(() => audit.startSnapshot(emptyFilter(1), NOW + 1)).toThrow(
      AuditQueryTemporarilyUnavailableError,
    );

    const secondDatabase = openExisting(directory);
    const secondSites = createSiteRepository(secondDatabase);
    expect(
      secondSites.recordArtifactAccess({
        siteId: SITE_ID,
        expectedDeploymentId: DEPLOYMENT_ID,
        accessedAt: new Date(NOW + 1_000).toISOString(),
      }),
    ).toBe(true);
    await expect(
      new InProcessDataMutationCoordinator().runExclusive(async () => "done"),
    ).resolves.toBe("done");

    let wakeups = 0;
    let wokeInsideTransaction = true;
    const service = new AuditQueryService(
      audit,
      {
        requestRunNow() {
          wakeups += 1;
          wokeInsideTransaction = database.inTransaction;
        },
      },
      () => NOW + 2,
    );
    const terminal = service.list({ cursor: encodeCursor(cursor), limit: 1 });
    expect(terminal.nextCursor).toBeNull();
    expect(wakeups).toBe(1);
    expect(wokeInsideTransaction).toBe(false);
    expect(rowCount(database, "audit_snapshot_leases")).toBe(0);
  });

  it("recovers persisted pending cleanup after reopening and expires the abandoned lease with controlled time", async () => {
    const created = createDatabase();
    insertAudit(created.database, "80000000-0000-4000-8000-000000000000", NOW);
    insertAudit(
      created.database,
      "70000000-0000-4000-8000-000000000000",
      NOW - 1,
    );
    created.audit.startSnapshot(emptyFilter(1), NOW);
    created.audit.requestCleanup(NOW, NOW);
    created.database.close();

    const reopened = openExisting(created.directory);
    const audit = createAuditRepository(reopened);
    const timer = new ControlledTimer(NOW);
    const scheduler = new AuditCleanupScheduler({
      repository: audit,
      retentionDays: 90,
      clock: () => timer.now,
      timer,
    });
    await scheduler.start();
    expect(cleanupState(reopened).pending).toBe(1);
    expect(timer.timeoutDelay).toBe(AUDIT_SNAPSHOT_LEASE_MS);

    timer.advance(AUDIT_SNAPSHOT_LEASE_MS);
    timer.fireTimeout();
    await flushAsyncWork();
    expect(cleanupState(reopened).pending).toBe(0);
    expect(rowCount(reopened, "audit_events")).toBe(0);
    await scheduler.stop();
  });

  it("cleans an event within forty controlled minutes even when a lease starts just before the fixed tick", async () => {
    const { database, audit } = createDatabase();
    const eventOccurredAt = NOW - DAY_MS + 1;
    insertAudit(
      database,
      "80000000-0000-4000-8000-000000000000",
      eventOccurredAt,
    );
    insertAudit(
      database,
      "70000000-0000-4000-8000-000000000000",
      eventOccurredAt + 1,
    );
    const timer = new ControlledTimer(NOW);
    const scheduler = new AuditCleanupScheduler({
      repository: audit,
      retentionDays: 1,
      clock: () => timer.now,
      timer,
    });
    await scheduler.start();
    expect(rowCount(database, "audit_events")).toBe(2);
    expect(timer.intervalMilliseconds).toBe(AUDIT_CLEANUP_INTERVAL_MS);
    expect(timer.intervalMilliseconds).toBe(30 * 60 * 1_000);

    timer.advance(timer.intervalMilliseconds! - 1);
    const leaseCreatedAt = timer.now;
    audit.startSnapshot(emptyFilter(1), timer.now);
    timer.advance(1);
    timer.fireInterval();
    await flushAsyncWork();
    expect(cleanupState(database).pending).toBe(1);
    expect(() => audit.startSnapshot(emptyFilter(1), timer.now)).toThrow(
      AuditQueryTemporarilyUnavailableError,
    );

    expect(timer.timeoutDueAt).not.toBeNull();
    expect(timer.timeoutDueAt).toBe(leaseCreatedAt + AUDIT_SNAPSHOT_LEASE_MS);
    timer.advance(timer.timeoutDueAt! - timer.now);
    timer.fireTimeout();
    await flushAsyncWork();
    expect(rowCount(database, "audit_events")).toBe(0);
    const expiredAt = eventOccurredAt + DAY_MS;
    expect(timer.now - expiredAt).toBeLessThanOrEqual(40 * 60 * 1_000);
    await scheduler.stop();
  });
});

class ControlledTimer implements AuditCleanupTimer {
  public now: number;
  public timeoutDelay: number | null = null;
  public timeoutDueAt: number | null = null;
  public intervalMilliseconds: number | null = null;
  #interval: (() => void) | null = null;
  #timeout: (() => void) | null = null;

  public constructor(now: number) {
    this.now = now;
  }
  public advance(milliseconds: number): void {
    this.now += milliseconds;
  }
  public setInterval(callback: () => void, milliseconds: number): unknown {
    this.#interval = callback;
    this.intervalMilliseconds = milliseconds;
    return "interval";
  }
  public clearInterval(): void {
    this.#interval = null;
    this.intervalMilliseconds = null;
  }
  public setTimeout(callback: () => void, milliseconds: number): unknown {
    this.#timeout = callback;
    this.timeoutDelay = milliseconds;
    this.timeoutDueAt = this.now + milliseconds;
    return "timeout";
  }
  public clearTimeout(): void {
    this.#timeout = null;
    this.timeoutDelay = null;
    this.timeoutDueAt = null;
  }
  public fireInterval(): void {
    this.#interval?.();
  }
  public fireTimeout(): void {
    const callback = this.#timeout;
    this.#timeout = null;
    this.timeoutDelay = null;
    this.timeoutDueAt = null;
    callback?.();
  }
}

function createDatabase(): {
  database: Database.Database;
  directory: string;
  audit: SqliteAuditRepository;
} {
  const directory = mkdtempSync(join(tmpdir(), "audit-snapshot-cleanup-"));
  directories.add(directory);
  const database = openExisting(directory);
  return { database, directory, audit: createAuditRepository(database) };
}

function createAuditRepository(
  database: Database.Database,
): SqliteAuditRepository {
  return new SqliteAuditRepository(
    database,
    NOOP_METRICS,
    NOOP_AUDIT_WRITE_OBSERVER,
  );
}

function createSiteRepository(
  database: Database.Database,
): SqliteSiteRepository {
  return new SqliteSiteRepository(
    database,
    NOOP_METRICS,
    createAuditRepository(database),
  );
}

function openExisting(directory: string): Database.Database {
  const database = openDatabase({
    databasePath: join(directory, "app.sqlite"),
    migrationsDirectory,
  });
  databases.push(database);
  return database;
}

function insertAudit(
  database: Database.Database,
  id: string,
  occurredAt: number,
  options: {
    action?: "site.created" | "site.deleted";
    resourceId?: string;
    outcome?: "succeeded" | "failed";
  } = {},
): void {
  const action = options.action ?? "site.deleted";
  const resourceId = options.resourceId ?? SITE_ID;
  const outcome = options.outcome ?? "succeeded";
  const errorCode = outcome === "failed" ? "INTERNAL_ERROR" : null;
  database
    .prepare(
      `
        INSERT INTO audit_events (
          id, occurred_at, request_id, correlation_id, actor_type, actor_id,
          action, resource_type, resource_id, outcome, error_code, metadata_json
        ) VALUES (?, ?, NULL, ?, 'anonymous', NULL, ?, 'site', ?, ?, ?, ?)
      `,
    )
    .run(
      id,
      occurredAt,
      crypto.randomUUID(),
      action,
      resourceId,
      outcome,
      errorCode,
      JSON.stringify({ siteId: resourceId, isSystem: false }),
    );
}

function createSite(repository: SqliteSiteRepository): void {
  const timestamp = new Date(NOW).toISOString();
  repository.createWithInitialDeployment(
    {
      siteId: SITE_ID,
      name: "Snapshot integration",
      slug: "snapshot-integration",
      isSystem: false,
      deploymentId: DEPLOYMENT_ID,
      label: null,
      sourceKind: "html",
      sourceFilename: "index.html",
      fileCount: 1,
      totalBytes: 10,
      createdAt: timestamp,
      updatedAt: timestamp,
      retentionPolicy: { mode: "finite", days: 14 },
    },
    {
      occurredAt: NOW,
      requestId: "req-create",
      correlationId: crypto.randomUUID(),
      actor: { type: "anonymous", id: null },
      action: "site.created",
      outcome: "succeeded",
      errorCode: null,
      resourceType: "site",
      resourceId: SITE_ID,
      metadata: {
        siteId: SITE_ID,
        deploymentId: DEPLOYMENT_ID,
        version: 1,
        isSystem: false,
      },
    },
  );
}

function emptyFilter(limit: number) {
  return {
    since: null,
    action: null,
    resourceId: null,
    outcome: null,
    limit,
  };
}

function decodeCursor(value: string): AuditCursorV1 {
  return JSON.parse(
    Buffer.from(value, "base64url").toString("utf8"),
  ) as AuditCursorV1;
}

function encodeCursor(value: AuditCursorV1): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function expectInvalidCursor(
  service: AuditQueryService,
  cursor: AuditCursorV1,
): void {
  expect(() =>
    service.list({ cursor: encodeCursor(cursor), limit: 1 }),
  ).toThrowError(
    expect.objectContaining<Partial<DomainError>>({ code: "INVALID_INPUT" }),
  );
}

async function expectInvalidHttpCursor(
  app: FastifyInstance,
  cursor: AuditCursorV1,
  limit = 1,
): Promise<void> {
  assertInvalidResponse(
    await app.inject({
      method: "GET",
      url: `/api/audit/events?cursor=${encodeURIComponent(
        encodeCursor(cursor),
      )}&limit=${limit}`,
    }),
  );
}

function assertInvalidResponse(
  response: { statusCode: number; json(): unknown },
  message = "Audit cursor is invalid or expired",
): void {
  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({
    error: {
      code: "INVALID_INPUT",
      message,
      details: {},
    },
  });
}

async function createAuditHttpApp(
  auditQueryService: AuditQueryService,
): Promise<FastifyInstance> {
  const unavailable = async (): Promise<never> => {
    throw new Error("Not used by Audit integration");
  };
  const unavailableSync = (): never => {
    throw new Error("Not used by Audit integration");
  };
  const app = Fastify({ logger: false });
  await registerSiteController(app, {
    publishingService: {
      createSite: unavailable,
      publishDeployment: unavailable,
      rollback: unavailable,
      deleteSite: unavailable,
    },
    queryService: {
      listSites: () => ({ sites: [] }),
      getSite: unavailableSync,
      getSiteBySlug: unavailableSync,
    },
    retentionService: {
      updatePolicy: unavailable,
      restore: unavailable,
    },
    auditQueryService,
    requestObserver: {
      register() {},
      noteError() {},
      writeFailure() {},
      contextFor() {
        return null;
      },
      observeArtifactBody() {},
      observeBadUrl() {},
    },
    auditAttemptObserver: { recordOnce() {} },
    healthCheck() {},
    maxUploadBytes: 1,
  } satisfies SiteControllerOptions);
  await app.ready();
  return app;
}

function rowCount(database: Database.Database, table: string): number {
  if (table !== "audit_events" && table !== "audit_snapshot_leases") {
    throw new TypeError("Unexpected integration table");
  }
  return (
    database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
      count: number;
    }
  ).count;
}

function cleanupState(database: Database.Database) {
  return database
    .prepare(
      "SELECT pending, cutoff_at FROM audit_cleanup_state WHERE singleton_id = 1",
    )
    .get() as { pending: 0 | 1; cutoff_at: number | null };
}

async function flushAsyncWork(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}
