import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../repositories/database.js";
import {
  AUDIT_SNAPSHOT_LEASE_MS,
  SqliteAuditRepository,
} from "../repositories/audit-repository.js";
import {
  AuditCleanupScheduler,
  type AuditCleanupTimer,
} from "./audit-cleanup-scheduler.js";

const NOW = Date.parse("2026-08-21T00:00:00.000Z");
const SITE_ID = "11111111-1111-4111-8111-111111111111";
const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations/", import.meta.url),
);
const resources: Array<{ database: Database.Database; directory: string }> = [];

afterEach(() => {
  for (const resource of resources.splice(0)) {
    if (resource.database.open) resource.database.close();
    rmSync(resource.directory, { recursive: true, force: true });
  }
});

describe("AuditCleanupScheduler", () => {
  it("persists pending cleanup until an abandoned snapshot expires, then deletes at the cutoff", async () => {
    const { database, repository } = createRepository();
    repository.insertSuccess(audit(NOW - 2 * 86_400_000));
    repository.insertSuccess(audit(NOW - 1));
    const first = repository.startSnapshot(
      { since: null, action: null, resourceId: null, outcome: null, limit: 1 },
      NOW,
    );
    expect(first.nextCursor).not.toBeNull();
    const timer = new ControlledTimer();
    let now = NOW;
    const scheduler = new AuditCleanupScheduler({
      repository,
      retentionDays: 1,
      clock: () => now,
      timer,
    });

    await scheduler.start();
    expect(cleanupState(database)).toEqual({
      pending: 1,
      cutoff_at: NOW - 86_400_000,
    });
    expect(eventCount(database)).toBe(2);

    now += AUDIT_SNAPSHOT_LEASE_MS;
    timer.fireTimeout();
    await flushAsyncWork();

    expect(cleanupState(database)).toEqual({ pending: 0, cutoff_at: null });
    expect(
      database.prepare("SELECT occurred_at FROM audit_events").all(),
    ).toEqual([{ occurred_at: NOW - 1 }]);
    await scheduler.stop();
  });

  it("preserves rows and pending state after a cleanup failure, then retries on the fixed tick", async () => {
    const { database, repository } = createRepository();
    repository.insertSuccess(audit(NOW - 2 * 86_400_000));
    database.exec(`
      CREATE TRIGGER reject_audit_cleanup BEFORE DELETE ON audit_events
      BEGIN SELECT RAISE(ABORT, 'injected cleanup failure'); END
    `);
    const timer = new ControlledTimer();
    const failures: unknown[] = [];
    const scheduler = new AuditCleanupScheduler({
      repository,
      retentionDays: 1,
      clock: () => NOW,
      timer,
      logger: { completed() {}, failed: (error) => failures.push(error) },
    });

    await scheduler.start();
    expect(eventCount(database)).toBe(1);
    expect(cleanupState(database).pending).toBe(1);
    expect(failures).toHaveLength(1);

    database.exec("DROP TRIGGER reject_audit_cleanup");
    timer.fireInterval();
    await flushAsyncWork();
    expect(eventCount(database)).toBe(0);
    expect(cleanupState(database).pending).toBe(0);
    await scheduler.stop();
  });

  it("coalesces overlapping wakeups and ignores work outside its lifecycle", async () => {
    let cleanupRequests = 0;
    const repository = {
      expireSnapshotLeases: () => ({ cleanupReady: false, nextExpiryAt: null }),
      requestCleanup: () => {
        cleanupRequests += 1;
        return { kind: "ready" as const };
      },
      completeCleanup: () => ({ kind: "idle" as const }),
    };
    const timer = new ControlledTimer();
    const scheduler = new AuditCleanupScheduler({
      repository,
      retentionDays: 90,
      clock: () => NOW,
      timer,
    });

    scheduler.requestRunNow();
    expect(cleanupRequests).toBe(0);
    await scheduler.start();
    expect(cleanupRequests).toBe(1);
    scheduler.requestRunNow();
    scheduler.requestRunNow();
    await flushAsyncWork();
    await flushAsyncWork();
    expect(cleanupRequests).toBe(3);

    await scheduler.stop();
    scheduler.requestRunNow();
    await scheduler.start();
    expect(cleanupRequests).toBe(3);
  });

  it("reschedules a lease deadline and handles a cleanup race that still reports waiting", async () => {
    let completeCalls = 0;
    let cleanupRequests = 0;
    const timer = new ControlledTimer();
    const scheduler = new AuditCleanupScheduler({
      repository: {
        expireSnapshotLeases: () => ({
          cleanupReady: false,
          nextExpiryAt: null,
        }),
        requestCleanup: () =>
          ++cleanupRequests === 1
            ? { kind: "waiting" as const, nextExpiryAt: NOW + 10 }
            : { kind: "ready" as const },
        completeCleanup: () => {
          completeCalls += 1;
          return { kind: "waiting" as const, nextExpiryAt: NOW + 20 };
        },
      },
      retentionDays: 90,
      clock: () => NOW,
      timer,
    });

    await scheduler.start();
    expect(timer.timeout).not.toBeNull();
    scheduler.requestRunNow();
    await flushAsyncWork();
    expect(timer.timeout).not.toBeNull();
    expect(completeCalls).toBe(1);
    await scheduler.stop();
  });

  it("cancels the abandoned-lease timer when an early wakeup completes cleanup", async () => {
    let cleanupRequests = 0;
    const timer = new ControlledTimer();
    const scheduler = new AuditCleanupScheduler({
      repository: {
        expireSnapshotLeases: () => ({
          cleanupReady: false,
          nextExpiryAt: null,
        }),
        requestCleanup: () =>
          ++cleanupRequests === 1
            ? { kind: "waiting" as const, nextExpiryAt: NOW + 10_000 }
            : { kind: "ready" as const },
        completeCleanup: () => ({
          kind: "completed" as const,
          deletedCount: 3,
          cutoff: NOW,
        }),
      },
      retentionDays: 90,
      clock: () => NOW,
      timer,
    });

    await scheduler.start();
    expect(timer.timeout).not.toBeNull();
    scheduler.requestRunNow();
    await flushAsyncWork();
    expect(timer.timeout).toBeNull();
    await scheduler.stop();
  });

  it("uses production adapters by default without starting work", () => {
    expect(
      new AuditCleanupScheduler({
        repository: {
          expireSnapshotLeases: () => ({
            cleanupReady: false,
            nextExpiryAt: null,
          }),
          requestCleanup: () => ({ kind: "ready" }),
          completeCleanup: () => ({ kind: "idle" }),
        },
        retentionDays: 90,
      }),
    ).toBeInstanceOf(AuditCleanupScheduler);
  });
});

class ControlledTimer implements AuditCleanupTimer {
  interval: (() => void) | null = null;
  timeout: (() => void) | null = null;
  setInterval(callback: () => void): unknown {
    this.interval = callback;
    return "interval";
  }
  clearInterval(): void {
    this.interval = null;
  }
  setTimeout(callback: () => void): unknown {
    this.timeout = callback;
    return "timeout";
  }
  clearTimeout(): void {
    this.timeout = null;
  }
  fireInterval(): void {
    this.interval?.();
  }
  fireTimeout(): void {
    const callback = this.timeout;
    this.timeout = null;
    callback?.();
  }
}

function createRepository() {
  const directory = mkdtempSync(join(tmpdir(), "audit-cleanup-"));
  const database = openDatabase({
    databasePath: join(directory, "app.sqlite"),
    migrationsDirectory,
  });
  resources.push({ database, directory });
  return { database, repository: new SqliteAuditRepository(database) };
}

function audit(occurredAt: number) {
  return {
    occurredAt,
    requestId: null,
    correlationId: crypto.randomUUID(),
    actor: { type: "system" as const, id: null },
    action: "site.deleted" as const,
    outcome: "succeeded" as const,
    errorCode: null,
    resourceType: "site" as const,
    resourceId: SITE_ID,
    metadata: { siteId: SITE_ID, isSystem: false },
  };
}

function cleanupState(database: Database.Database) {
  return database
    .prepare(
      "SELECT pending, cutoff_at FROM audit_cleanup_state WHERE singleton_id = 1",
    )
    .get() as { pending: 0 | 1; cutoff_at: number | null };
}

function eventCount(database: Database.Database): number {
  return (
    database.prepare("SELECT COUNT(*) AS count FROM audit_events").get() as {
      count: number;
    }
  ).count;
}

async function flushAsyncWork(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}
