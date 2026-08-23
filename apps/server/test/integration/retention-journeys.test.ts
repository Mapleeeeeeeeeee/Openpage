import { Readable } from "node:stream";
import { deflateRawSync } from "node:zlib";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  errorResponseSchema,
  siteDetailResponseSchema,
  siteListResponseSchema,
  type SiteDetailResponse,
} from "@static-html-publishing/contracts";
import { afterEach, describe, expect, it } from "vitest";

import {
  createApplication,
  type Application,
  type ApplicationPaths,
} from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { ServiceClock } from "../../src/domain/models.js";
import { ApplicationMetrics } from "../../src/observability/metrics.js";
import {
  createStructuredLogger,
  type OperationalEvent,
} from "../../src/observability/structured-logger.js";
import { ExpireDueSitesError } from "../../src/repositories/site-repository.js";
import type { SchedulerTimer } from "../../src/services/retention-scheduler.js";

type ZipEntry = {
  name: string;
  content: string;
};

type RetentionHarness = {
  application: Application;
  artifactOrigin: string;
  artifactPublicBaseUrl: string;
  clock: MutableClock;
  dataDirectory: string;
  managementBaseUrl: string;
  rootDirectory: string;
};

const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations", import.meta.url),
);
const INITIAL_TIME = "2026-08-16T00:00:00.000Z";
const openHarnesses = new Set<RetentionHarness>();
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  await Promise.allSettled([...openHarnesses].map(closeHarness));
  await Promise.all(
    [...temporaryDirectories].map(async (directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
  temporaryDirectories.clear();
});

describe("site retention lifecycle journeys", () => {
  it("Journey 1 persists finite and forever policies while system and forever sites never expire", async () => {
    const harness = await startHarness();
    const created = await createHtmlSite(
      harness,
      "retention-policy",
      "default-retention",
    );

    expect(created.retention).toEqual({ mode: "finite", days: 14 });
    expect(created.lifecycle).toEqual({
      status: "active",
      lastActivityAt: INITIAL_TIME,
      expiresAt: "2026-08-30T00:00:00.000Z",
    });

    const detail = await getSite(harness, created.id);
    expect(detail).toEqual(created);

    harness.clock.set("2026-08-16T00:30:00.000Z");
    const maximumFinite = await patchRetention(harness, created.id, {
      mode: "finite",
      days: 365,
    });
    expect(maximumFinite.retention).toEqual({ mode: "finite", days: 365 });
    expect(maximumFinite.lifecycle).toEqual({
      status: "active",
      lastActivityAt: "2026-08-16T00:30:00.000Z",
      expiresAt: "2027-08-16T00:30:00.000Z",
    });
    expect(await getSite(harness, created.id)).toEqual(maximumFinite);
    expect(
      (await listSites(harness)).find((site) => site.id === created.id),
    ).toEqual(
      expect.objectContaining({
        retention: { mode: "finite", days: 365 },
        lifecycle: maximumFinite.lifecycle,
      }),
    );

    harness.clock.set("2026-08-16T01:00:00.000Z");
    const finite = await patchRetention(harness, created.id, {
      mode: "finite",
      days: 1,
    });
    expect(finite.retention).toEqual({ mode: "finite", days: 1 });
    expect(finite.lifecycle).toEqual({
      status: "active",
      lastActivityAt: "2026-08-16T01:00:00.000Z",
      expiresAt: "2026-08-17T01:00:00.000Z",
    });

    const listedFinite = (await listSites(harness)).find(
      (site) => site.id === created.id,
    );
    expect(listedFinite).toEqual(
      expect.objectContaining({
        id: created.id,
        retention: { mode: "finite", days: 1 },
        lifecycle: finite.lifecycle,
      }),
    );

    for (const invalidDays of [0, 366]) {
      const response = await fetch(
        `${harness.managementBaseUrl}/api/sites/${created.id}/retention`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "finite", days: invalidDays }),
        },
      );
      expect(response.status).toBe(400);
      expect(errorResponseSchema.parse(await response.json())).toEqual({
        error: {
          code: "INVALID_INPUT",
          message: "Request input is invalid",
          details: {},
        },
      });
    }
    expect((await getSite(harness, created.id)).lifecycle).toEqual(
      finite.lifecycle,
    );

    harness.clock.set("2026-08-16T02:00:00.000Z");
    const forever = await patchRetention(harness, created.id, {
      mode: "forever",
    });
    expect(forever.retention).toEqual({ mode: "forever" });
    expect(forever.lifecycle).toEqual({
      status: "active",
      lastActivityAt: "2026-08-16T02:00:00.000Z",
      expiresAt: null,
    });

    const systemSite =
      await harness.application.publishingService.createSystemSite({
        name: "System retention fixture",
        slug: "system-retention-fixture",
        upload: {
          filename: "index.html",
          stream: Readable.from("<!doctype html><p>system-forever</p>"),
        },
      });
    expect(systemSite).toMatchObject({
      isSystem: true,
      retention: { mode: "forever" },
      lifecycle: {
        status: "active",
        lastActivityAt: "2026-08-16T02:00:00.000Z",
        expiresAt: null,
      },
    });

    harness.clock.set("2036-08-16T02:00:00.000Z");
    await expect(harness.application.retentionService.sweep()).resolves.toEqual(
      {
        expiredSites: 0,
        purgedSites: 0,
        artifactCleanupFailures: 0,
      },
    );
    expect((await getSite(harness, created.id)).lifecycle).toEqual(
      forever.lifecycle,
    );
    expect((await getSite(harness, systemSite.id)).lifecycle).toEqual(
      systemSite.lifecycle,
    );
  });

  it("Journey 2 extends expiry after each valid root, HTML, and nested asset GET or HEAD", async () => {
    const harness = await startHarness();
    const archive = createZip([
      {
        name: "index.html",
        content:
          '<!doctype html><p>nested-retention</p><img src="assets/logo.svg">',
      },
      {
        name: "assets/logo.svg",
        content:
          '<svg xmlns="http://www.w3.org/2000/svg"><text>nested-logo</text></svg>',
      },
    ]);
    const created = await createZipSite(harness, "retention-access", archive);
    const unslashedUrl = created.artifactUrl.slice(0, -1);
    const assetUrl = new URL("assets/logo.svg", created.artifactUrl);

    harness.clock.set("2026-08-16T00:10:00.000Z");
    const redirect = await fetch(artifactRequestUrl(harness, unslashedUrl), {
      redirect: "manual",
    });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get("location")).toBe("/s/retention-access/");
    expect(await redirect.text()).toContain("/s/retention-access/");
    await expectActiveLifecycle(
      harness,
      created.id,
      "2026-08-16T00:10:00.000Z",
      "2026-08-30T00:10:00.000Z",
    );

    harness.clock.set("2026-08-16T00:15:00.000Z");
    const redirectHead = await fetch(
      artifactRequestUrl(harness, unslashedUrl),
      { method: "HEAD", redirect: "manual" },
    );
    expect(redirectHead.status).toBe(308);
    expect(redirectHead.headers.get("location")).toBe("/s/retention-access/");
    expect(await redirectHead.text()).toBe("");
    await expectActiveLifecycle(
      harness,
      created.id,
      "2026-08-16T00:15:00.000Z",
      "2026-08-30T00:15:00.000Z",
    );

    harness.clock.set("2026-08-16T00:20:00.000Z");
    const html = await fetch(artifactRequestUrl(harness, created.artifactUrl));
    expect(html.status).toBe(200);
    expect(await html.text()).toBe(
      '<!doctype html><p>nested-retention</p><img src="assets/logo.svg">',
    );
    await expectActiveLifecycle(
      harness,
      created.id,
      "2026-08-16T00:20:00.000Z",
      "2026-08-30T00:20:00.000Z",
    );

    harness.clock.set("2026-08-16T00:30:00.000Z");
    const asset = await fetch(artifactRequestUrl(harness, assetUrl));
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><text>nested-logo</text></svg>',
    );
    await expectActiveLifecycle(
      harness,
      created.id,
      "2026-08-16T00:30:00.000Z",
      "2026-08-30T00:30:00.000Z",
    );

    harness.clock.set("2026-08-16T00:40:00.000Z");
    const assetHead = await fetch(artifactRequestUrl(harness, assetUrl), {
      method: "HEAD",
    });
    expect(assetHead.status).toBe(200);
    expect(assetHead.headers.get("content-type")).toBe(
      "image/svg+xml; charset=utf-8",
    );
    expect(await assetHead.text()).toBe("");
    const afterValidAccess = await expectActiveLifecycle(
      harness,
      created.id,
      "2026-08-16T00:40:00.000Z",
      "2026-08-30T00:40:00.000Z",
    );

    harness.clock.set("2026-08-16T00:50:00.000Z");
    const missing = await fetch(
      artifactRequestUrl(
        harness,
        new URL("assets/missing.svg", created.artifactUrl),
      ),
    );
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("");
    expect((await getSite(harness, created.id)).lifecycle).toEqual(
      afterValidAccess.lifecycle,
    );

    harness.clock.set("2026-08-16T01:00:00.000Z");
    const missingHead = await fetch(
      artifactRequestUrl(
        harness,
        new URL("assets/missing.svg", created.artifactUrl),
      ),
      { method: "HEAD" },
    );
    expect(missingHead.status).toBe(404);
    expect(await missingHead.text()).toBe("");
    expect((await getSite(harness, created.id)).lifecycle).toEqual(
      afterValidAccess.lifecycle,
    );
  });

  it("Journey 3 expires a due site without changing its activity, history, or files", async () => {
    const harness = await startHarness();
    const created = await createHtmlSite(
      harness,
      "retention-expiry",
      "expiry-version-one",
    );

    harness.clock.set("2026-08-16T00:10:00.000Z");
    const updated = await publishZip(
      harness,
      created.id,
      createZip([
        {
          name: "index.html",
          content: "<!doctype html><p>expiry-version-two</p>",
        },
        { name: "assets/data.json", content: '{"version":2}' },
      ]),
    );
    expect(updated.deployments).toHaveLength(2);

    harness.clock.set("2026-08-16T00:20:00.000Z");
    const finite = await patchRetention(harness, created.id, {
      mode: "finite",
      days: 1,
    });
    expect(finite.lifecycle).toEqual({
      status: "active",
      lastActivityAt: "2026-08-16T00:20:00.000Z",
      expiresAt: "2026-08-17T00:20:00.000Z",
    });

    harness.clock.set("2026-08-17T00:20:00.000Z");
    await expect(harness.application.retentionService.sweep()).resolves.toEqual(
      {
        expiredSites: 1,
        purgedSites: 0,
        artifactCleanupFailures: 0,
      },
    );

    const expired = await getSite(harness, created.id);
    expect(expired.lifecycle).toEqual({
      status: "expired",
      lastActivityAt: "2026-08-16T00:20:00.000Z",
      expiredAt: "2026-08-17T00:20:00.000Z",
      purgeAfter: "2026-08-20T00:20:00.000Z",
    });
    expect(expired.activeDeploymentId).toBe(updated.activeDeploymentId);
    expect(expired.deployments).toEqual(updated.deployments);

    const resolvedBySlugResponse = await fetch(
      `${harness.managementBaseUrl}/api/sites/by-slug/${created.slug}`,
    );
    expect(resolvedBySlugResponse.status).toBe(200);
    expect(
      siteDetailResponseSchema.parse(await resolvedBySlugResponse.json()),
    ).toEqual(expired);

    const activeDeploymentDirectory = path.join(
      harness.dataDirectory,
      "artifacts",
      created.id,
      updated.activeDeploymentId,
    );
    const inactiveDeploymentDirectory = path.join(
      harness.dataDirectory,
      "artifacts",
      created.id,
      created.activeDeploymentId,
    );
    expect((await stat(activeDeploymentDirectory)).isDirectory()).toBe(true);
    expect((await stat(inactiveDeploymentDirectory)).isDirectory()).toBe(true);
    expect(
      await readFile(
        path.join(inactiveDeploymentDirectory, "index.html"),
        "utf8",
      ),
    ).toBe("<!doctype html><p>expiry-version-one</p>");
    expect(
      await readFile(
        path.join(activeDeploymentDirectory, "index.html"),
        "utf8",
      ),
    ).toBe("<!doctype html><p>expiry-version-two</p>");
    expect(
      await readFile(
        path.join(activeDeploymentDirectory, "assets", "data.json"),
        "utf8",
      ),
    ).toBe('{"version":2}');

    const unslashedUrl = expired.artifactUrl.slice(0, -1);
    const artifactUrls = [
      unslashedUrl,
      expired.artifactUrl,
      new URL("assets/data.json", expired.artifactUrl).toString(),
    ];
    for (const method of ["GET", "HEAD"] as const) {
      for (const url of artifactUrls) {
        const response = await fetch(artifactRequestUrl(harness, url), {
          method,
          redirect: "manual",
        });
        expect(response.status).toBe(404);
        expect(await response.text()).toBe("");
      }
    }

    const afterDeniedAccess = await getSite(harness, created.id);
    expect(afterDeniedAccess.lifecycle).toEqual(expired.lifecycle);
    expect(afterDeniedAccess.activeDeploymentId).toBe(
      updated.activeDeploymentId,
    );
    expect(afterDeniedAccess.deployments).toEqual(updated.deployments);
    expect((await stat(activeDeploymentDirectory)).isDirectory()).toBe(true);
    expect((await stat(inactiveDeploymentDirectory)).isDirectory()).toBe(true);
    expect(
      await readFile(
        path.join(inactiveDeploymentDirectory, "index.html"),
        "utf8",
      ),
    ).toBe("<!doctype html><p>expiry-version-one</p>");
    expect(
      await readFile(
        path.join(activeDeploymentDirectory, "index.html"),
        "utf8",
      ),
    ).toBe("<!doctype html><p>expiry-version-two</p>");
    expect(
      await readFile(
        path.join(activeDeploymentDirectory, "assets", "data.json"),
        "utf8",
      ),
    ).toBe('{"version":2}');
  });

  it("preserves the automatic expiration failure when its best-effort Audit write also fails", async () => {
    const metrics = new ApplicationMetrics();
    const logLines: string[] = [];
    const harness = await startHarness({
      metrics,
      structuredLogger: createStructuredLogger({
        stdout: { write: (line) => logLines.push(line) },
        stderr: { write: (line) => logLines.push(line) },
        clock: { now: () => new Date("2026-08-17T00:00:00.000Z") },
      }),
    });
    const created = await createHtmlSite(
      harness,
      "retention-failure-causality",
      "artifact-must-survive",
    );
    const due = await patchRetention(harness, created.id, {
      mode: "finite",
      days: 1,
    });
    harness.clock.set("2026-08-17T00:00:00.000Z");
    harness.application.database.exec(`
      CREATE TRIGGER force_expiration_mutation_failure
      BEFORE UPDATE OF lifecycle_status ON site_retention
      WHEN NEW.lifecycle_status = 'expired'
      BEGIN
        SELECT RAISE(ABORT, 'forced product expiration failure');
      END;
      CREATE TRIGGER force_expiration_audit_failure
      BEFORE INSERT ON audit_events
      WHEN NEW.action = 'site.expired' AND NEW.outcome = 'failed'
      BEGIN
        SELECT RAISE(ABORT, 'forced expiration Audit failure');
      END;
    `);

    let sweepError: unknown;
    try {
      await harness.application.retentionService.sweep();
    } catch (error: unknown) {
      sweepError = error;
    }
    expect(sweepError).toBeInstanceOf(ExpireDueSitesError);
    expect((sweepError as ExpireDueSitesError).originalError).toMatchObject({
      message: "forced product expiration failure",
    });
    expect(String(sweepError)).not.toContain("forced expiration Audit failure");

    const persisted = await getSite(harness, created.id);
    expect(persisted.lifecycle).toEqual(due.lifecycle);
    const artifactResponse = await fetch(
      artifactRequestUrl(harness, created.artifactUrl),
    );
    expect(artifactResponse.status).toBe(200);
    expect(await artifactResponse.text()).toBe(
      "<!doctype html><p>artifact-must-survive</p>",
    );
    expect(
      harness.application.database
        .prepare(
          "SELECT COUNT(*) AS count FROM audit_events WHERE action = 'site.expired'",
        )
        .get(),
    ).toEqual({ count: 0 });
    const exposition = await metrics.registry.metrics();
    expect(exposition).toContain(
      'page_retention_site_transitions_total{operation="expired",outcome="failed"} 1',
    );
    expect(exposition).toContain(
      'page_audit_write_failures_total{operation="site.expired",outcome="failed"} 1',
    );
    const auditFailures = logLines
      .map((line) => JSON.parse(line) as OperationalEvent)
      .filter((event) => event.event === "audit.write.failed");
    expect(auditFailures).toEqual([
      expect.objectContaining({
        component: "audit",
        event: "audit.write.failed",
        operation: "site.expired",
        requestId: null,
        outcome: "failed",
        siteId: created.id,
      }),
    ]);
  });

  it("preserves the automatic purge failure when its best-effort Audit write also fails", async () => {
    const metrics = new ApplicationMetrics();
    const logLines: string[] = [];
    const harness = await startHarness({
      metrics,
      structuredLogger: createStructuredLogger({
        stdout: { write: (line) => logLines.push(line) },
        stderr: { write: (line) => logLines.push(line) },
        clock: { now: () => new Date("2026-08-20T00:00:00.000Z") },
      }),
    });
    const created = await createHtmlSite(
      harness,
      "purge-failure-causality",
      "purge-artifact-must-survive",
    );
    await patchRetention(harness, created.id, { mode: "finite", days: 1 });
    harness.clock.set("2026-08-17T00:00:00.000Z");
    await expect(harness.application.retentionService.sweep()).resolves.toEqual(
      {
        expiredSites: 1,
        purgedSites: 0,
        artifactCleanupFailures: 0,
      },
    );
    const expired = await getSite(harness, created.id);
    if (expired.lifecycle.status !== "expired") {
      throw new Error("Expected expired lifecycle fixture");
    }
    harness.clock.set(expired.lifecycle.purgeAfter);
    harness.application.database.exec(`
      CREATE TRIGGER force_purge_mutation_failure
      BEFORE DELETE ON sites
      WHEN OLD.id = '${created.id}'
      BEGIN
        SELECT RAISE(ABORT, 'forced product purge failure');
      END;
      CREATE TRIGGER force_purge_audit_failure
      BEFORE INSERT ON audit_events
      WHEN NEW.action = 'site.purged' AND NEW.outcome = 'failed'
      BEGIN
        SELECT RAISE(ABORT, 'forced purge Audit failure');
      END;
    `);

    let sweepError: unknown;
    try {
      await harness.application.retentionService.sweep();
    } catch (error: unknown) {
      sweepError = error;
    }
    expect(sweepError).toMatchObject({
      message: "forced product purge failure",
    });
    expect(String(sweepError)).not.toContain("forced purge Audit failure");
    expect((await getSite(harness, created.id)).lifecycle).toEqual(
      expired.lifecycle,
    );
    const artifactResponse = await fetch(
      artifactRequestUrl(harness, created.artifactUrl),
    );
    expect(artifactResponse.status).toBe(404);
    expect(
      (
        await stat(
          path.join(
            harness.dataDirectory,
            "artifacts",
            created.id,
            created.activeDeploymentId,
            "index.html",
          ),
        )
      ).isFile(),
    ).toBe(true);
    expect(
      harness.application.database
        .prepare(
          "SELECT COUNT(*) AS count FROM audit_events WHERE action = 'site.purged'",
        )
        .get(),
    ).toEqual({ count: 0 });
    const exposition = await metrics.registry.metrics();
    expect(exposition).toContain(
      'page_retention_site_transitions_total{operation="purged",outcome="failed"} 1',
    );
    expect(exposition).toContain(
      'page_audit_write_failures_total{operation="site.purged",outcome="failed"} 1',
    );
    const auditFailures = logLines
      .map((line) => JSON.parse(line) as OperationalEvent)
      .filter((event) => event.event === "audit.write.failed");
    expect(auditFailures).toEqual([
      expect.objectContaining({
        component: "audit",
        operation: "site.purged",
        requestId: null,
        outcome: "failed",
        siteId: created.id,
      }),
    ]);
  });

  it("Journey 4 restores before the deadline but rejects equality and elapsed deadlines until sweep purges", async () => {
    const harness = await startHarness();
    const restorable = await createHtmlSite(
      harness,
      "retention-restore",
      "restore-version-one",
    );
    const equality = await createHtmlSite(
      harness,
      "retention-restore-equality",
      "equality-marker",
    );
    const elapsed = await createHtmlSite(
      harness,
      "retention-restore-elapsed",
      "elapsed-marker",
    );

    harness.clock.set("2026-08-16T00:05:00.000Z");
    const restorableWithHistory = await publishHtml(
      harness,
      restorable.id,
      "restore-version-two",
    );
    const originalDeploymentIds = restorableWithHistory.deployments.map(
      ({ id }) => id,
    );

    harness.clock.set("2026-08-16T00:10:00.000Z");
    for (const site of [restorableWithHistory, equality, elapsed]) {
      await patchRetention(harness, site.id, { mode: "finite", days: 1 });
    }

    harness.clock.set("2026-08-17T00:10:00.000Z");
    await expect(harness.application.retentionService.sweep()).resolves.toEqual(
      {
        expiredSites: 3,
        purgedSites: 0,
        artifactCleanupFailures: 0,
      },
    );
    const equalityExpired = await getSite(harness, equality.id);
    const elapsedExpired = await getSite(harness, elapsed.id);
    expect(equalityExpired.lifecycle).toEqual({
      status: "expired",
      lastActivityAt: "2026-08-16T00:10:00.000Z",
      expiredAt: "2026-08-17T00:10:00.000Z",
      purgeAfter: "2026-08-20T00:10:00.000Z",
    });
    expect(elapsedExpired.lifecycle).toEqual(equalityExpired.lifecycle);
    const equalityFilesBeforeFailedRestore = await snapshotSiteArtifacts(
      harness,
      equality.id,
    );
    const elapsedFilesBeforeFailedRestore = await snapshotSiteArtifacts(
      harness,
      elapsed.id,
    );
    expect(equalityFilesBeforeFailedRestore).toEqual({
      [`${equality.activeDeploymentId}/index.html`]: Buffer.from(
        "<!doctype html><p>equality-marker</p>",
      ),
    });
    expect(elapsedFilesBeforeFailedRestore).toEqual({
      [`${elapsed.activeDeploymentId}/index.html`]: Buffer.from(
        "<!doctype html><p>elapsed-marker</p>",
      ),
    });

    harness.clock.set("2026-08-20T00:09:59.999Z");
    const restoreResponse = await fetch(
      `${harness.managementBaseUrl}/api/sites/${restorable.id}/restore`,
      { method: "POST" },
    );
    expect(restoreResponse.status).toBe(200);
    const restored = siteDetailResponseSchema.parse(
      await restoreResponse.json(),
    );
    expect(restored.artifactUrl).toBe(restorable.artifactUrl);
    expect(restored.activeDeploymentId).toBe(
      restorableWithHistory.activeDeploymentId,
    );
    expect(restored.deployments.map(({ id }) => id)).toEqual(
      originalDeploymentIds,
    );
    expect(restored.lifecycle).toEqual({
      status: "active",
      lastActivityAt: "2026-08-20T00:09:59.999Z",
      expiresAt: "2026-08-21T00:09:59.999Z",
    });
    const restoredArtifact = await fetch(
      artifactRequestUrl(harness, restored.artifactUrl),
    );
    expect(restoredArtifact.status).toBe(200);
    expect(await restoredArtifact.text()).toBe(
      "<!doctype html><p>restore-version-two</p>",
    );

    harness.clock.set("2026-08-20T00:10:00.000Z");
    await expectRestoreNotFound(harness, equality.id);
    const equalityAfterFailedRestore = await getSite(harness, equality.id);
    expect(equalityAfterFailedRestore).toEqual(equalityExpired);
    expect(equalityAfterFailedRestore.activeDeploymentId).toBe(
      equality.activeDeploymentId,
    );
    expect(equalityAfterFailedRestore.deployments).toEqual(
      equalityExpired.deployments,
    );
    expect(await snapshotSiteArtifacts(harness, equality.id)).toEqual(
      equalityFilesBeforeFailedRestore,
    );

    harness.clock.set("2026-08-20T00:10:00.001Z");
    await expectRestoreNotFound(harness, elapsed.id);
    const elapsedAfterFailedRestore = await getSite(harness, elapsed.id);
    expect(elapsedAfterFailedRestore).toEqual(elapsedExpired);
    expect(elapsedAfterFailedRestore.activeDeploymentId).toBe(
      elapsed.activeDeploymentId,
    );
    expect(elapsedAfterFailedRestore.deployments).toEqual(
      elapsedExpired.deployments,
    );
    expect(await snapshotSiteArtifacts(harness, elapsed.id)).toEqual(
      elapsedFilesBeforeFailedRestore,
    );

    await expect(harness.application.retentionService.sweep()).resolves.toEqual(
      {
        expiredSites: 0,
        purgedSites: 2,
        artifactCleanupFailures: 0,
      },
    );
    await expectSiteNotFound(harness, equality.id);
    await expectSiteNotFound(harness, elapsed.id);
    await expectSiteDirectory(harness, equality.id, false);
    await expectSiteDirectory(harness, elapsed.id, false);
    expect((await getSite(harness, restored.id)).lifecycle.status).toBe(
      "active",
    );
  });

  it("Journey 5 permanently deletes metadata, history, and files and permits an unrelated site at the same slug", async () => {
    const harness = await startHarness();
    const created = await createHtmlSite(
      harness,
      "retention-reuse",
      "deleted-version-one",
    );

    harness.clock.set("2026-08-16T00:05:00.000Z");
    const updated = await publishZip(
      harness,
      created.id,
      createZip([
        {
          name: "index.html",
          content: "<!doctype html><p>deleted-version-two</p>",
        },
        { name: "assets/old.json", content: '{"old":true}' },
      ]),
    );
    const deletedDeploymentIds = updated.deployments.map(({ id }) => id);
    expect(deletedDeploymentIds).toHaveLength(2);

    harness.clock.set("2026-08-16T00:10:00.000Z");
    await patchRetention(harness, created.id, { mode: "finite", days: 1 });
    harness.clock.set("2026-08-17T00:10:00.000Z");
    await expect(harness.application.retentionService.sweep()).resolves.toEqual(
      {
        expiredSites: 1,
        purgedSites: 0,
        artifactCleanupFailures: 0,
      },
    );

    harness.clock.set("2026-08-20T00:10:00.000Z");
    await expect(harness.application.retentionService.sweep()).resolves.toEqual(
      {
        expiredSites: 0,
        purgedSites: 1,
        artifactCleanupFailures: 0,
      },
    );

    const listedAfterPurge = await listSites(harness);
    expect(listedAfterPurge.some((site) => site.id === created.id)).toBe(false);
    await expectSiteNotFound(harness, created.id);
    await expectSiteDirectory(harness, created.id, false);
    expect(databaseCount(harness, "sites", "id", created.id)).toBe(0);
    expect(
      databaseCount(harness, "site_retention", "site_id", created.id),
    ).toBe(0);
    expect(databaseCount(harness, "deployments", "site_id", created.id)).toBe(
      0,
    );

    for (const url of [
      updated.artifactUrl,
      new URL("assets/old.json", updated.artifactUrl).toString(),
    ]) {
      const response = await fetch(artifactRequestUrl(harness, url));
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    }

    const recreated = await createHtmlSite(
      harness,
      "retention-reuse",
      "new-unrelated-content",
    );
    expect(recreated.id).not.toBe(created.id);
    expect(recreated.artifactUrl).toBe(created.artifactUrl);
    expect(recreated.deployments).toHaveLength(1);
    expect(recreated.deployments[0]).toMatchObject({
      versionNumber: 1,
      isActive: true,
    });
    expect(deletedDeploymentIds).not.toContain(recreated.activeDeploymentId);
    expect(recreated.deployments.map(({ id }) => id)).not.toEqual(
      deletedDeploymentIds,
    );
    expect(
      (await listSites(harness)).filter((site) => site.slug === recreated.slug),
    ).toEqual([expect.objectContaining({ id: recreated.id })]);
    const recreatedArtifact = await fetch(
      artifactRequestUrl(harness, recreated.artifactUrl),
    );
    expect(recreatedArtifact.status).toBe(200);
    expect(await recreatedArtifact.text()).toBe(
      "<!doctype html><p>new-unrelated-content</p>",
    );
  });
});

async function startHarness(
  options: {
    metrics?: ApplicationMetrics;
    structuredLogger?: ReturnType<typeof createStructuredLogger>;
  } = {},
): Promise<RetentionHarness> {
  const rootDirectory = await mkdtemp(
    path.join(tmpdir(), "retention-journeys-"),
  );
  temporaryDirectories.add(rootDirectory);
  const dataDirectory = path.join(rootDirectory, "data");
  const webDistributionDirectory = path.join(rootDirectory, "web-dist");
  await mkdir(webDistributionDirectory, { recursive: true });
  await writeFile(
    path.join(webDistributionDirectory, "index.html"),
    "<!doctype html><p>retention journey dashboard</p>",
  );
  const artifactPublicBaseUrl = "http://artifacts.example.test:3001";
  const loadedConfig = loadConfig(
    {
      NODE_ENV: "production",
      APP_DATA_DIR: dataDirectory,
      MANAGEMENT_HOST: "127.0.0.1",
      MANAGEMENT_PORT: "3000",
      MANAGEMENT_PUBLIC_URL: "http://management.example.test:3000",
      ARTIFACT_HOST: "127.0.0.1",
      ARTIFACT_PORT: "3001",
      ARTIFACT_PUBLIC_BASE_URL: artifactPublicBaseUrl,
      DEFAULT_SITE_RETENTION_DAYS: "14",
      RETENTION_SWEEP_INTERVAL_SECONDS: "86400",
    },
    rootDirectory,
  );
  const config = {
    ...loadedConfig,
    managementPort: 0,
    artifactPort: 0,
  };
  const paths: ApplicationPaths = {
    migrationsDirectory,
    webDistributionDirectory,
  };
  const clock = new MutableClock(INITIAL_TIME);
  const application = await createApplication(config, paths, {
    clock,
    retentionTimer: new InertSchedulerTimer(),
    retentionLogger: new SilentRetentionLogger(),
    ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
    ...(options.structuredLogger === undefined
      ? {}
      : { structuredLogger: options.structuredLogger }),
  });
  await application.start();
  const managementBaseUrl = listenerOrigin(
    application.managementServer.server.address(),
  );
  const artifactOrigin = listenerOrigin(
    application.artifactServer.server.address(),
  );
  const harness: RetentionHarness = {
    application,
    artifactOrigin,
    artifactPublicBaseUrl,
    clock,
    dataDirectory,
    managementBaseUrl,
    rootDirectory,
  };
  openHarnesses.add(harness);
  return harness;
}

async function closeHarness(harness: RetentionHarness): Promise<void> {
  harness.application.managementServer.server.closeAllConnections();
  harness.application.artifactServer.server.closeAllConnections();
  await harness.application.close();
  openHarnesses.delete(harness);
}

async function createHtmlSite(
  harness: RetentionHarness,
  slug: string,
  marker: string,
): Promise<SiteDetailResponse> {
  return await createSite(
    harness,
    slug,
    "index.html",
    Buffer.from(`<!doctype html><p>${marker}</p>`),
  );
}

async function createZipSite(
  harness: RetentionHarness,
  slug: string,
  archive: Buffer,
): Promise<SiteDetailResponse> {
  return await createSite(harness, slug, "site.zip", archive);
}

async function createSite(
  harness: RetentionHarness,
  slug: string,
  filename: string,
  content: Buffer,
): Promise<SiteDetailResponse> {
  const form = new FormData();
  form.append("name", `Site ${slug}`);
  form.append("slug", slug);
  form.append("artifact", new Blob([Uint8Array.from(content)]), filename);
  const response = await fetch(`${harness.managementBaseUrl}/api/sites`, {
    method: "POST",
    body: form,
  });
  expect(response.status).toBe(201);
  const created = siteDetailResponseSchema.parse(await response.json());
  expect(created.artifactUrl).toBe(
    `${harness.artifactPublicBaseUrl}/s/${slug}/`,
  );
  return created;
}

async function publishHtml(
  harness: RetentionHarness,
  siteId: string,
  marker: string,
): Promise<SiteDetailResponse> {
  return await publish(
    harness,
    siteId,
    "index.html",
    Buffer.from(`<!doctype html><p>${marker}</p>`),
  );
}

async function publishZip(
  harness: RetentionHarness,
  siteId: string,
  archive: Buffer,
): Promise<SiteDetailResponse> {
  return await publish(harness, siteId, "site.zip", archive);
}

async function publish(
  harness: RetentionHarness,
  siteId: string,
  filename: string,
  content: Buffer,
): Promise<SiteDetailResponse> {
  const form = new FormData();
  const current = harness.application.repository.findDetailById(siteId);
  if (current === null) {
    throw new Error(`Test site '${siteId}' was not found before publish`);
  }
  form.append("expectedActiveDeploymentId", current.activeDeploymentId);
  form.append("artifact", new Blob([Uint8Array.from(content)]), filename);
  const response = await fetch(
    `${harness.managementBaseUrl}/api/sites/${siteId}/deployments`,
    { method: "POST", body: form },
  );
  expect(response.status).toBe(201);
  return siteDetailResponseSchema.parse(await response.json());
}

async function patchRetention(
  harness: RetentionHarness,
  siteId: string,
  policy: { mode: "finite"; days: number } | { mode: "forever" },
): Promise<SiteDetailResponse> {
  const response = await fetch(
    `${harness.managementBaseUrl}/api/sites/${siteId}/retention`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(policy),
    },
  );
  expect(response.status).toBe(200);
  return siteDetailResponseSchema.parse(await response.json());
}

async function getSite(
  harness: RetentionHarness,
  siteId: string,
): Promise<SiteDetailResponse> {
  const response = await fetch(
    `${harness.managementBaseUrl}/api/sites/${siteId}`,
  );
  expect(response.status).toBe(200);
  return siteDetailResponseSchema.parse(await response.json());
}

async function expectActiveLifecycle(
  harness: RetentionHarness,
  siteId: string,
  lastActivityAt: string,
  expiresAt: string,
): Promise<SiteDetailResponse> {
  const site = await getSite(harness, siteId);
  expect(site.lifecycle).toEqual({
    status: "active",
    lastActivityAt,
    expiresAt,
  });
  return site;
}

async function listSites(harness: RetentionHarness) {
  const response = await fetch(`${harness.managementBaseUrl}/api/sites`);
  expect(response.status).toBe(200);
  return siteListResponseSchema.parse(await response.json()).sites;
}

async function expectRestoreNotFound(
  harness: RetentionHarness,
  siteId: string,
): Promise<void> {
  const response = await fetch(
    `${harness.managementBaseUrl}/api/sites/${siteId}/restore`,
    { method: "POST" },
  );
  expect(response.status).toBe(404);
  expect(errorResponseSchema.parse(await response.json())).toEqual({
    error: {
      code: "SITE_NOT_FOUND",
      message: `Site '${siteId}' was not found`,
      details: { siteId },
    },
  });
}

async function expectSiteNotFound(
  harness: RetentionHarness,
  siteId: string,
): Promise<void> {
  const response = await fetch(
    `${harness.managementBaseUrl}/api/sites/${siteId}`,
  );
  expect(response.status).toBe(404);
  expect(errorResponseSchema.parse(await response.json())).toEqual({
    error: {
      code: "SITE_NOT_FOUND",
      message: `Site '${siteId}' was not found`,
      details: { siteId },
    },
  });
}

async function expectSiteDirectory(
  harness: RetentionHarness,
  siteId: string,
  shouldExist: boolean,
): Promise<void> {
  const directory = path.join(harness.dataDirectory, "artifacts", siteId);
  if (shouldExist) {
    expect((await stat(directory)).isDirectory()).toBe(true);
    return;
  }
  await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
}

async function snapshotSiteArtifacts(
  harness: RetentionHarness,
  siteId: string,
): Promise<Record<string, Buffer>> {
  const siteDirectory = path.join(harness.dataDirectory, "artifacts", siteId);
  return await readArtifactFiles(siteDirectory, siteDirectory);
}

async function readArtifactFiles(
  rootDirectory: string,
  currentDirectory: string,
): Promise<Record<string, Buffer>> {
  const snapshot: Record<string, Buffer> = {};
  const entries = await readdir(currentDirectory, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(currentDirectory, entry.name);
    if (entry.isDirectory()) {
      Object.assign(
        snapshot,
        await readArtifactFiles(rootDirectory, entryPath),
      );
      continue;
    }
    snapshot[path.relative(rootDirectory, entryPath)] =
      await readFile(entryPath);
  }
  return snapshot;
}

function databaseCount(
  harness: RetentionHarness,
  table: "sites" | "site_retention" | "deployments",
  column: "id" | "site_id",
  value: string,
): number {
  const row = harness.application.database
    .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = ?`)
    .get(value) as { count: number };
  return row.count;
}

function listenerOrigin(address: string | AddressInfo | null): string {
  if (address === null || typeof address === "string") {
    throw new Error("Expected the test server to listen on a TCP address");
  }
  return `http://127.0.0.1:${address.port}`;
}

function artifactRequestUrl(
  harness: RetentionHarness,
  publicUrl: string | URL,
): URL {
  const parsed = new URL(publicUrl);
  expect(parsed.origin).toBe(harness.artifactPublicBaseUrl);
  return new URL(
    `${parsed.pathname}${parsed.search}${parsed.hash}`,
    harness.artifactOrigin,
  );
}

class MutableClock implements ServiceClock {
  #current: Date;

  public constructor(timestamp: string) {
    this.#current = new Date(timestamp);
  }

  public now(): Date {
    return new Date(this.#current);
  }

  public set(timestamp: string): void {
    this.#current = new Date(timestamp);
  }
}

class InertSchedulerTimer implements SchedulerTimer {
  public setInterval(_callback: () => void, _milliseconds: number): unknown {
    return Symbol("inert-retention-interval");
  }

  public clearInterval(_handle: unknown): void {}
}

class SilentRetentionLogger {
  public warn(
    _context: Readonly<Record<string, unknown>>,
    _message: string,
  ): void {}

  public error(
    _context: Readonly<Record<string, unknown>>,
    _message: string,
  ): void {}
}

function createZip(entries: readonly ZipEntry[]): Buffer {
  const localRecords: Buffer[] = [];
  const centralRecords: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const filename = Buffer.from(entry.name, "utf8");
    const uncompressed = Buffer.from(entry.content, "utf8");
    const compressed = deflateRawSync(uncompressed);
    const checksum = crc32(uncompressed);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x0403_4b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(filename.length, 26);
    const localRecord = Buffer.concat([localHeader, filename, compressed]);
    localRecords.push(localRecord);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x0201_4b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(filename.length, 28);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralRecords.push(Buffer.concat([centralHeader, filename]));
    localOffset += localRecord.length;
  }

  const centralDirectory = Buffer.concat(centralRecords);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x0605_4b50, 0);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localRecords, centralDirectory, endRecord]);
}

function crc32(input: Buffer): number {
  let crc = 0xffff_ffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb8_8320 : 0);
    }
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}
