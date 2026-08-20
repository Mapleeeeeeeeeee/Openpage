import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../../src/repositories/database.js";
import { SqliteAuditRepository } from "../../src/repositories/audit-repository.js";
import { SqliteSiteRepository } from "../../src/repositories/site-repository.js";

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
  it("persists a validated success through the public writer contract", () => {
    const { database } = createDatabase();
    const repository = new SqliteAuditRepository(database);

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
    const repository = new SqliteAuditRepository(database);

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

  it("rolls back site metadata when the success Audit insert fails", () => {
    const { database } = createDatabase();
    const repository = new SqliteSiteRepository(database);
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
    ).toThrow(/injected audit failure/);
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM sites").get(),
    ).toEqual({ count: 0 });
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM deployments").get(),
    ).toEqual({ count: 0 });
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM audit_events").get(),
    ).toEqual({ count: 0 });
  });

  it("keeps Audit history after the audited site is deleted", () => {
    const { database } = createDatabase();
    const repository = new SqliteSiteRepository(database);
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
