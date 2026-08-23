import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { promisify } from "node:util";

import { createApplication } from "../apps/server/dist/app.js";
import { loadConfig } from "../apps/server/dist/config.js";

class MutableClock {
  #timestamp;
  constructor(timestamp) {
    this.#timestamp = timestamp;
  }
  now() {
    return new Date(this.#timestamp);
  }
  set(timestamp) {
    assert.ok(timestamp !== null);
    assert.ok(Date.parse(timestamp) >= Date.parse(this.#timestamp));
    this.#timestamp = timestamp;
  }
  advanceMilliseconds(milliseconds) {
    this.#timestamp = new Date(
      Date.parse(this.#timestamp) + milliseconds,
    ).toISOString();
  }
}

const workspaceDirectory = fileURLToPath(new URL("../", import.meta.url));
const cliPackage = JSON.parse(
  await readFile(
    path.join(workspaceDirectory, "apps/cli/package.json"),
    "utf8",
  ),
);
const cliVersion = cliPackage.version;
const execFileAsync = promisify(execFile);
const builtDriver = path.join(
  workspaceDirectory,
  "scripts/test/fixtures/cli-built-driver.mjs",
);
const migrationsDirectory = path.join(workspaceDirectory, "migrations");
const webDistributionDirectory = path.join(workspaceDirectory, "apps/web/dist");
const temporaryDirectory = await mkdtemp(
  path.join(tmpdir(), "openpage-cli-acceptance-"),
);
let childTemporaryDirectory;
let homeDirectory;
let configDirectory;
let fixtureDirectory;
let installedCli;
let installedCliPackageDirectory;
const clock = new MutableClock("2026-08-19T00:00:00.000Z");
let application;
let artifactProxy;
let managementOrigin;
let artifactOrigin;
const operationalEvents = [];

try {
  childTemporaryDirectory = path.join(temporaryDirectory, "child-tmp");
  homeDirectory = path.join(temporaryDirectory, "home");
  configDirectory = path.join(temporaryDirectory, "config", "openpage");
  fixtureDirectory = path.join(temporaryDirectory, "fixtures");
  await Promise.all([
    mkdir(childTemporaryDirectory, { recursive: true }),
    mkdir(homeDirectory, { recursive: true }),
    mkdir(fixtureDirectory, { recursive: true }),
  ]);
  ({ shimPath: installedCli, packageDirectory: installedCliPackageDirectory } =
    await installCliPackage());
  ({ application, managementOrigin, artifactOrigin, artifactProxy } =
    await startApplication(clock));
  await exerciseBuiltCli();
  process.stdout.write(
    "CLI acceptance passed: built deploy, audit, management, retention, config, open, errors, and signals\n",
  );
} finally {
  await closeApplicationAndProxy(application, artifactProxy);
  await rm(temporaryDirectory, { recursive: true, force: true });
}

async function exerciseBuiltCli() {
  const htmlPath = path.join(fixtureDirectory, "report.html");
  const zipPath = path.join(fixtureDirectory, "site.zip");
  const directoryPath = path.join(fixtureDirectory, "directory");
  await writeFile(htmlPath, "<!doctype html><p>html-v1</p>");
  await writeFile(
    zipPath,
    createZip([
      { name: "index.html", content: "<!doctype html><p>zip-v1</p>" },
    ]),
  );
  await mkdir(path.join(directoryPath, "assets"), { recursive: true });
  await writeFile(
    path.join(directoryPath, "index.html"),
    '<!doctype html><p>directory-v1</p><script src="assets/app.js"></script>',
  );
  await writeFile(path.join(directoryPath, "assets/app.js"), "window.ok=true;");

  const named = successfulJson(
    await runBuilt([
      "deploy",
      htmlPath,
      "--name",
      "Report",
      "--label",
      "First",
      "--days",
      "30",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  assert.equal(named.name, "Report");
  assert.equal(named.deployments[0].label, "First");
  assert.deepEqual(named.retention, { mode: "finite", days: 30 });
  assert.equal(named.deployments[0].sourceFilename, "report.html");
  const namedShow = successfulJson(
    await runBuilt(["show", named.id, "--json", "--api-url", managementOrigin]),
  );
  assert.deepEqual(namedShow.data, { site: named, deployment: null });
  const namedHistory = successfulJson(
    await runBuilt([
      "history",
      named.id,
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  );
  assert.deepEqual(namedHistory.data, {
    siteId: named.id,
    artifactUrl: named.artifactUrl,
    deployments: named.deployments,
  });
  assert.deepEqual(
    namedHistory.data.deployments.map(({ label }) => label),
    ["First"],
  );
  clock.advanceMilliseconds(1_000);

  const foreverDeploymentAnchor = clock.now().toISOString();
  const forever = successfulJson(
    await runBuilt([
      "deploy",
      zipPath,
      "--forever",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  assert.deepEqual(forever.retention, { mode: "forever" });
  assert.equal(forever.lifecycle.lastActivityAt, foreverDeploymentAnchor);
  assert.equal(forever.lifecycle.expiresAt, null);
  assert.equal(forever.deployments[0].sourceFilename, "site.zip");
  assert.deepEqual(Object.keys(forever.retention), ["mode"]);
  assert.deepEqual(Object.keys(forever.lifecycle).sort(), [
    "expiresAt",
    "lastActivityAt",
    "status",
  ]);
  clock.advanceMilliseconds(1_000);

  const directory = successfulJson(
    await runBuilt([
      "deploy",
      directoryPath,
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  assert.match(directory.id, /^[0-9a-f-]{36}$/u);
  assert.equal(directory.id, directory.name);
  assert.equal(directory.id, directory.slug);
  assert.deepEqual(directory.retention, { mode: "forever" });
  assert.equal(directory.lifecycle.expiresAt, null);
  assert.notEqual(directory.id, named.id);
  assert.notEqual(directory.id, forever.id);
  assert.equal(
    await (
      await fetch(
        new URL("assets/app.js", mapArtifactUrl(directory.artifactUrl)),
      )
    ).text(),
    "window.ok=true;",
  );
  clock.advanceMilliseconds(1_000);

  const repeatedDirectory = successfulJson(
    await runBuilt([
      "deploy",
      directoryPath,
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  assert.notEqual(repeatedDirectory.id, directory.id);
  assert.equal(repeatedDirectory.deployments[0].versionNumber, 1);
  clock.advanceMilliseconds(1_000);

  const updatePath = path.join(fixtureDirectory, "report-v2.html");
  await writeFile(updatePath, "<!doctype html><p>html-v2</p>");
  const updated = successfulJson(
    await runBuilt([
      "deploy",
      updatePath,
      "--to",
      named.artifactUrl,
      "--label",
      "Second",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  assert.equal(updated.id, named.id);
  assert.equal(updated.artifactUrl, named.artifactUrl);
  assert.equal(updated.deployments.length, 2);
  assert.equal(updated.deployments[0].label, "Second");

  const thirdPath = path.join(fixtureDirectory, "report-v3.html");
  await writeFile(thirdPath, "<!doctype html><p>html-v3</p>");
  clock.advanceMilliseconds(1_000);
  const third = successfulJson(
    await runBuilt([
      "deploy",
      thirdPath,
      "--to",
      named.id,
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  assert.equal(third.deployments[0].label, "Deployment 3");

  const listed = successfulJson(
    await runBuilt(["list", "--json", "--api-url", managementOrigin]),
  );
  assert.deepEqual(Object.keys(listed).sort(), ["data", "ok"]);
  assert.equal(listed.data.sites.length, 4);
  const listedUpdated = listed.data.sites.find((site) => site.id === named.id);
  const shown = successfulJson(
    await runBuilt(["show", named.id, "--json", "--api-url", managementOrigin]),
  ).data.site;
  assert.equal(listedUpdated.activeDeploymentId, shown.activeDeploymentId);
  assert.equal(listedUpdated.updatedAt, shown.updatedAt);
  const humanList = await runBuilt(["list", "--api-url", managementOrigin]);
  assert.equal(humanList.status, 0);
  assert.equal(humanList.stderr, "");
  assert.equal(
    humanList.stdout,
    [
      "SITE ID\tNAME\tSTATUS\tUPDATED\tURL",
      `${third.id}\t${third.name}\tactive\t${third.updatedAt}\t${third.artifactUrl}`,
      `${repeatedDirectory.id}\t${repeatedDirectory.name}\tactive\t${repeatedDirectory.updatedAt}\t${repeatedDirectory.artifactUrl}`,
      `${directory.id}\t${directory.name}\tactive\t${directory.updatedAt}\t${directory.artifactUrl}`,
      `${forever.id}\t${forever.name}\tactive\t${forever.updatedAt}\t${forever.artifactUrl}`,
      "",
    ].join("\n"),
  );

  const history = successfulJson(
    await runBuilt([
      "history",
      named.id,
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data;
  assert.deepEqual(
    history.deployments.map(({ versionNumber, label }) => ({
      versionNumber,
      label,
    })),
    [
      { versionNumber: 3, label: "Deployment 3" },
      { versionNumber: 2, label: "Second" },
      { versionNumber: 1, label: "First" },
    ],
  );
  const rolledBack = successfulJson(
    await runBuilt([
      "rollback",
      named.id,
      "2",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  assert.equal(rolledBack.deployments.length, 3);
  assert.equal(
    rolledBack.deployments.find((deployment) => deployment.isActive)
      .versionNumber,
    2,
  );
  assert.match(
    await (await fetch(mapArtifactUrl(named.artifactUrl))).text(),
    /html-v2/u,
  );
  await exerciseAudit(named.id);

  await exerciseConflict(named, updatePath);
  await exerciseRetentionAndDelete(htmlPath);
  await exerciseOpenModes(named.id, named.artifactUrl);
  await exerciseConfig();
  await exerciseErrors(directoryPath);
  await exerciseSignals();
}

async function exerciseAudit(siteId) {
  await exerciseInstalledCliAuditLifecycle();

  const first = auditJson(
    await runBuilt([
      "audit",
      "list",
      "--resource",
      siteId,
      "--limit",
      "2",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  );
  assert.equal(first.events.length, 2);
  assert.equal(typeof first.nextCursor, "string");
  assert.ok(first.events.every((event) => event.resourceId === siteId));

  const second = auditJson(
    await runBuilt([
      "audit",
      "list",
      "--cursor",
      first.nextCursor,
      "--limit",
      "2",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  );
  assert.equal(second.events.length, 2);
  assert.equal(second.nextCursor, null);
  assert.equal(
    new Set([...first.events, ...second.events].map(({ id }) => id)).size,
    4,
  );

  const human = await runBuilt([
    "audit",
    "list",
    "--resource",
    siteId,
    "--limit",
    "500",
    "--api-url",
    managementOrigin,
  ]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^TIME\s+ACTION\s+OUTCOME\s+ACTOR\s+RESOURCE\n/u);

  const now = clock.now().getTime();
  application.database
    .prepare(
      `
    UPDATE audit_cleanup_state
    SET pending = 1, requested_at = ?, cutoff_at = ? WHERE singleton_id = 1
  `,
    )
    .run(now, now - 1);
  const unavailable = await runBuilt([
    "audit",
    "list",
    "--json",
    "--api-url",
    managementOrigin,
  ]);
  expectJsonError(unavailable, 7, "AUDIT_QUERY_TEMPORARILY_UNAVAILABLE");
  const unavailableDocument = JSON.parse(unavailable.stdout);
  assert.equal(typeof unavailableDocument.error.details.retryAfterMs, "number");
  assert.match(unavailableDocument.error.details.requestId, /^req-[0-9a-z]+$/u);
  assert.equal(unavailable.stdout.trim().split("\n").length, 1);
  assert.equal(unavailable.stderr, "");
  assertAuditUnavailableLog(unavailableDocument.error.details.requestId);

  const unavailableHuman = await runBuilt([
    "audit",
    "list",
    "--api-url",
    managementOrigin,
  ]);
  assert.equal(unavailableHuman.status, 7);
  assert.equal(unavailableHuman.stdout, "");
  const humanRequestId =
    /^AUDIT_QUERY_TEMPORARILY_UNAVAILABLE:.*\nRequest ID: (req-[0-9a-z]+)\n$/u.exec(
      unavailableHuman.stderr,
    )?.[1];
  assert.ok(humanRequestId);
  assertAuditUnavailableLog(humanRequestId);
  application.database.exec(`
    UPDATE audit_cleanup_state
    SET pending = 0, requested_at = NULL, cutoff_at = NULL
    WHERE singleton_id = 1
  `);
}

async function exerciseInstalledCliAuditLifecycle() {
  const journeyPath = path.join(fixtureDirectory, "audit-lifecycle.html");
  await writeFile(journeyPath, "<!doctype html><p>audit-v1</p>");
  const operationalStart = operationalEvents.length;
  const created = successfulJson(
    await runBuilt([
      "deploy",
      journeyPath,
      "--name",
      "Audit lifecycle",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  clock.advanceMilliseconds(1_000);
  await writeFile(journeyPath, "<!doctype html><p>audit-v2</p>");
  const published = successfulJson(
    await runBuilt([
      "deploy",
      journeyPath,
      "--to",
      created.id,
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  clock.advanceMilliseconds(1_000);
  successfulJson(
    await runBuilt([
      "rollback",
      created.id,
      "1",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  );

  const beforeDelete = auditJson(
    await runBuilt([
      "audit",
      "list",
      "--resource",
      created.id,
      "--limit",
      "10",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  );
  assert.deepEqual(
    beforeDelete.events.map(({ action, outcome }) => ({ action, outcome })),
    [
      { action: "deployment.rolled_back", outcome: "succeeded" },
      { action: "deployment.published", outcome: "succeeded" },
      { action: "site.created", outcome: "succeeded" },
    ],
  );
  assert.equal(published.deployments.length, 2);
  assertAuditRequestIdsMatchHttpCompletions(
    beforeDelete.events,
    operationalEvents.slice(operationalStart),
    ["rollbackSite", "createDeployment", "createSite"],
  );

  clock.advanceMilliseconds(1_000);
  successfulJson(
    await runBuilt([
      "delete",
      created.id,
      "--yes",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  );
  assert.equal(application.repository.findDetailById(created.id), null);
  const afterDelete = auditJson(
    await runBuilt([
      "audit",
      "list",
      "--resource",
      created.id,
      "--limit",
      "10",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  );
  assert.deepEqual(
    afterDelete.events.map(({ action, outcome }) => ({ action, outcome })),
    [
      { action: "site.deleted", outcome: "succeeded" },
      { action: "deployment.rolled_back", outcome: "succeeded" },
      { action: "deployment.published", outcome: "succeeded" },
      { action: "site.created", outcome: "succeeded" },
    ],
  );
  assertAuditRequestIdsMatchHttpCompletions(
    afterDelete.events,
    operationalEvents.slice(operationalStart),
    ["deleteSite", "rollbackSite", "createDeployment", "createSite"],
  );

  const now = clock.now().getTime();
  const cutoff = now - 90 * 24 * 60 * 60 * 1_000;
  application.database
    .prepare("UPDATE audit_events SET occurred_at = ? WHERE resource_id = ?")
    .run(cutoff, created.id);
  assert.deepEqual(application.auditRepository.requestCleanup(cutoff, now), {
    kind: "ready",
  });
  assert.deepEqual(application.auditRepository.completeCleanup(now), {
    kind: "completed",
    deletedCount: 4,
    cutoff,
  });
  const afterCleanup = auditJson(
    await runBuilt([
      "audit",
      "list",
      "--resource",
      created.id,
      "--limit",
      "10",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  );
  assert.deepEqual(afterCleanup, { events: [], nextCursor: null });
}

function assertAuditRequestIdsMatchHttpCompletions(
  auditEvents,
  operationalSlice,
  expectedOperations,
) {
  const completions = operationalSlice.filter(
    (event) =>
      event.event === "request.completed" &&
      expectedOperations.includes(event.operation),
  );
  assert.deepEqual(
    completions.map(({ operation }) => operation).sort(),
    [...expectedOperations].sort(),
  );
  const requestIdByOperation = new Map(
    completions.map((event) => [event.operation, event.requestId]),
  );
  assert.deepEqual(
    auditEvents.map(({ requestId }) => requestId),
    expectedOperations.map((operation) => requestIdByOperation.get(operation)),
  );
  assert.ok(
    auditEvents.every(({ requestId }) => /^req-[0-9a-z]+$/u.test(requestId)),
  );
}

async function installCliPackage() {
  const packDirectory = path.join(temporaryDirectory, "packs");
  const installDirectory = path.join(temporaryDirectory, "installed-cli");
  await Promise.all([
    mkdir(packDirectory, { recursive: true }),
    mkdir(installDirectory, { recursive: true }),
  ]);
  const packageDirectories = [
    "packages/contracts",
    "packages/artifact-policy",
    "packages/api-client",
    "apps/cli",
  ];
  const archives = [];
  for (const relativeDirectory of packageDirectories) {
    const { stdout } = await execFileAsync(
      "pnpm",
      ["pack", "--json", "--pack-destination", packDirectory],
      {
        cwd: path.join(workspaceDirectory, relativeDirectory),
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    archives.push(JSON.parse(stdout).filename);
  }
  await execFileAsync(
    "npm",
    [
      "install",
      "--prefix",
      installDirectory,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      ...archives,
    ],
    {
      cwd: installDirectory,
      encoding: "utf8",
      env: isolatedNpmEnvironment(),
      maxBuffer: 10 * 1024 * 1024,
    },
  );

  const shimPath = path.join(installDirectory, "node_modules", ".bin", "page");
  const packageDirectory = path.join(
    installDirectory,
    "node_modules",
    "@static-html-publishing",
    "cli",
  );
  const packedPackage = JSON.parse(
    await readFile(path.join(packageDirectory, "package.json"), "utf8"),
  );
  assert.deepEqual(packedPackage.bin, { page: "./dist/main.js" });
  const shimStats = await lstat(shimPath);
  assert.equal(shimStats.isSymbolicLink(), true);
  const installedMain = path.join(packageDirectory, "dist", "main.js");
  assert.equal(await realpath(shimPath), await realpath(installedMain));
  await access(shimPath, fsConstants.X_OK);
  assert.match(
    await readFile(installedMain, "utf8"),
    /^#!\/usr\/bin\/env node\n/u,
  );

  const help = await runProcess(shimPath, ["--help"], childEnvironment());
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: page \[options\] \[command\]/u);
  assert.equal(help.stderr, "");
  const version = await runProcess(shimPath, ["--version"], childEnvironment());
  assert.deepEqual(version, {
    status: 0,
    signal: null,
    stdout: `${cliVersion}\n`,
    stderr: "",
  });
  return { shimPath, packageDirectory };
}

async function exerciseConflict(site, updatePath) {
  const proxy = await startDelayedMutationProxy(managementOrigin);
  try {
    const stale = runBuilt([
      "deploy",
      updatePath,
      "--to",
      site.id,
      "--label",
      "Stale",
      "--json",
      "--api-url",
      proxy.origin,
    ]);
    await withTimeout(
      proxy.mutationArrived,
      5_000,
      "stale update did not arrive",
    );
    const winner = successfulJson(
      await runBuilt([
        "deploy",
        updatePath,
        "--to",
        site.id,
        "--label",
        "Winner",
        "--json",
        "--api-url",
        managementOrigin,
      ]),
    ).data.site;
    const stateAfterWinner = application.repository.findDetailById(site.id);
    const filesAfterWinner = await readdir(
      path.join(temporaryDirectory, "data", "artifacts", site.id),
    );
    assert.equal(
      stateAfterWinner.activeDeploymentId,
      winner.activeDeploymentId,
    );
    proxy.releaseMutation();
    expectJsonError(await stale, 4, "STALE_DEPLOYMENT");
    assert.deepEqual(
      application.repository.findDetailById(site.id),
      stateAfterWinner,
    );
    assert.deepEqual(
      await readdir(
        path.join(temporaryDirectory, "data", "artifacts", site.id),
      ),
      filesAfterWinner,
    );
    assert.equal(
      stateAfterWinner.deployments.some(
        (deployment) => deployment.label === "Stale",
      ),
      false,
    );
    const forced = successfulJson(
      await runBuilt([
        "deploy",
        updatePath,
        "--to",
        site.id,
        "--force",
        "--json",
        "--api-url",
        managementOrigin,
      ]),
    ).data.site;
    assert.equal(forced.id, site.id);

    const invalidDirectory = path.join(fixtureDirectory, "invalid-directory");
    await mkdir(invalidDirectory);
    await writeFile(path.join(invalidDirectory, "asset.js"), "unsafe");
    const before = application.repository.findDetailById(site.id);
    expectJsonError(
      await runBuilt([
        "deploy",
        invalidDirectory,
        "--to",
        site.id,
        "--force",
        "--json",
        "--api-url",
        managementOrigin,
      ]),
      2,
      "ROOT_INDEX_REQUIRED",
    );
    assert.deepEqual(application.repository.findDetailById(site.id), before);

    const unsafeZip = createZip([
      { name: "index.html", content: "safe" },
      { name: "../escape.html", content: "must not escape" },
    ]);
    const beforeDirectForce = application.repository.findDetailById(site.id);
    const beforeArtifactFiles = await readdir(
      path.join(temporaryDirectory, "data", "artifacts", site.id),
    );
    const unsafeForm = new FormData();
    unsafeForm.set(
      "expectedActiveDeploymentId",
      beforeDirectForce.activeDeploymentId,
    );
    unsafeForm.set("force", "true");
    unsafeForm.set(
      "artifact",
      new File([unsafeZip], "unsafe.zip", { type: "application/zip" }),
    );
    const unsafeResponse = await fetch(
      new URL(`/api/sites/${site.id}/deployments`, managementOrigin),
      { method: "POST", body: unsafeForm },
    );
    assert.equal(unsafeResponse.status, 422);
    assert.deepEqual(await unsafeResponse.json(), {
      error: {
        code: "INVALID_ARTIFACT",
        message: "invalid relative path: ../escape.html",
        details: {},
      },
    });
    assert.deepEqual(
      application.repository.findDetailById(site.id),
      beforeDirectForce,
    );
    assert.deepEqual(
      await readdir(
        path.join(temporaryDirectory, "data", "artifacts", site.id),
      ),
      beforeArtifactFiles,
    );
  } finally {
    proxy.releaseMutation();
    await proxy.close();
  }
}

async function exerciseRetentionAndDelete(htmlPath) {
  const restorable = successfulJson(
    await runBuilt([
      "deploy",
      htmlPath,
      "--days",
      "1",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  clock.set(restorable.lifecycle.expiresAt);
  await application.retentionService.sweep();
  const restored = successfulJson(
    await runBuilt([
      "restore",
      restorable.id,
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  assert.equal(restored.lifecycle.status, "active");

  const foreverRetentionAnchor = clock.now().toISOString();
  const foreverRetention = successfulJson(
    await runBuilt([
      "retention",
      restorable.id,
      "--forever",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  assert.deepEqual(foreverRetention.retention, { mode: "forever" });
  assert.deepEqual(foreverRetention.lifecycle, {
    status: "active",
    lastActivityAt: foreverRetentionAnchor,
    expiresAt: null,
  });
  const foreverShow = successfulJson(
    await runBuilt([
      "show",
      restorable.id,
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  assert.deepEqual(foreverShow.retention, { mode: "forever" });
  assert.equal(foreverShow.lifecycle.expiresAt, null);
  const finiteRetentionAnchor = clock.now().toISOString();
  const finite = successfulJson(
    await runBuilt([
      "retention",
      restorable.id,
      "--days",
      "2",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  assert.deepEqual(finite.retention, { mode: "finite", days: 2 });
  assert.equal(finite.lifecycle.lastActivityAt, finiteRetentionAnchor);
  assert.equal(
    finite.lifecycle.expiresAt,
    new Date(
      Date.parse(finiteRetentionAnchor) + 2 * 24 * 60 * 60 * 1_000,
    ).toISOString(),
  );
  assert.ok(
    Date.parse(finite.lifecycle.expiresAt) >
      Date.parse(finite.lifecycle.lastActivityAt),
  );

  const purged = successfulJson(
    await runBuilt([
      "deploy",
      htmlPath,
      "--days",
      "1",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  ).data.site;
  clock.set(purged.lifecycle.expiresAt);
  await application.retentionService.sweep();
  const expired = application.repository.findDetailById(purged.id);
  assert.equal(expired.lifecycle.status, "expired");
  const expiredFiles = await readdir(
    path.join(temporaryDirectory, "data", "artifacts", purged.id),
  );
  const expiredJson = await runBuilt([
    "deploy",
    htmlPath,
    "--to",
    purged.id,
    "--force",
    "--json",
    "--api-url",
    managementOrigin,
  ]);
  assert.equal(expiredJson.status, 7);
  assert.equal(expiredJson.signal, null);
  assert.equal(expiredJson.stderr, "");
  const expiredDocument = JSON.parse(expiredJson.stdout);
  assert.deepEqual(expiredDocument, {
    ok: false,
    error: {
      code: "SITE_EXPIRED",
      message: `Site '${purged.id}' is expired`,
      details: {
        siteId: purged.id,
        requestId: expiredDocument.error.details.requestId,
      },
    },
  });
  assert.match(expiredDocument.error.details.requestId, /^req-[0-9a-z]+$/u);
  const expectedExpiredError = `SITE_EXPIRED: Site '${purged.id}' is expired\n`;
  const expiredHuman = await runBuilt([
    "deploy",
    htmlPath,
    "--to",
    purged.id,
    "--force",
    "--api-url",
    managementOrigin,
  ]);
  assert.equal(expiredHuman.status, 7);
  assert.equal(expiredHuman.signal, null);
  assert.equal(expiredHuman.stdout, "");
  assert.match(
    expiredHuman.stderr,
    new RegExp(
      `^${escapeRegex(expectedExpiredError)}Request ID: req-[0-9a-z]+\\n$`,
      "u",
    ),
  );
  const expiredQuiet = await runBuilt([
    "deploy",
    htmlPath,
    "--to",
    purged.id,
    "--force",
    "--quiet",
    "--api-url",
    managementOrigin,
  ]);
  assert.equal(expiredQuiet.status, 7);
  assert.equal(expiredQuiet.signal, null);
  assert.equal(expiredQuiet.stdout, "");
  assert.match(
    expiredQuiet.stderr,
    new RegExp(
      `^${escapeRegex(expectedExpiredError)}Request ID: req-[0-9a-z]+\\n$`,
      "u",
    ),
  );
  assert.deepEqual(application.repository.findDetailById(purged.id), expired);
  assert.deepEqual(
    await readdir(
      path.join(temporaryDirectory, "data", "artifacts", purged.id),
    ),
    expiredFiles,
  );
  clock.set(expired.lifecycle.purgeAfter);
  await application.retentionService.sweep();
  expectJsonError(
    await runBuilt([
      "restore",
      purged.id,
      "--json",
      "--api-url",
      managementOrigin,
    ]),
    3,
    "SITE_NOT_FOUND",
  );

  const withoutYes = await runBuilt([
    "delete",
    restorable.id,
    "--json",
    "--api-url",
    managementOrigin,
  ]);
  expectJsonError(withoutYes, 2, "USAGE_ERROR");
  successfulJson(
    await runBuilt([
      "delete",
      restorable.id,
      "--yes",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
  );
  assert.equal(application.repository.findDetailById(restorable.id), null);
  expectJsonError(
    await runBuilt([
      "show",
      restorable.id,
      "--json",
      "--api-url",
      managementOrigin,
    ]),
    3,
    "SITE_NOT_FOUND",
  );

  const artifact = new File([await readFile(htmlPath)], "report.html", {
    type: "text/html",
  });
  const form = new FormData();
  form.set("name", "Reused slug");
  form.set("slug", restorable.slug);
  form.set("artifact", artifact);
  const reusedResponse = await fetch(new URL("/api/sites", managementOrigin), {
    method: "POST",
    body: form,
  });
  assert.equal(reusedResponse.status, 201);
  const reused = await reusedResponse.json();
  assert.equal(reused.slug, restorable.slug);
  assert.notEqual(reused.id, restorable.id);
  assert.equal(reused.deployments[0].versionNumber, 1);
}

async function exerciseOpenModes(siteId, artifactUrl) {
  const browserLogPath = path.join(temporaryDirectory, "browser.log");
  const human = await runDriver(
    ["open", siteId, "--api-url", managementOrigin],
    {
      browserLogPath,
    },
  );
  assert.deepEqual(human, {
    exitCode: 0,
    stdout: `Opened ${artifactUrl}\n`,
    stderr: "",
    openedUrls: [artifactUrl],
  });
  assert.equal(await readFile(browserLogPath, "utf8"), `${artifactUrl}\n`);

  const quiet = await runDriver(
    ["open", siteId, "--quiet", "--api-url", managementOrigin],
    { browserLogPath },
  );
  assert.deepEqual(quiet, {
    exitCode: 0,
    stdout: `${artifactUrl}\n`,
    stderr: "",
    openedUrls: [artifactUrl],
  });

  const json = await runDriver(
    ["open", siteId, "--json", "--api-url", managementOrigin],
    { browserLogPath },
  );
  assert.deepEqual(json, {
    exitCode: 0,
    stdout: `${JSON.stringify({
      ok: true,
      data: { artifactUrl, opened: false },
    })}\n`,
    stderr: "",
    openedUrls: [],
  });

  const failure = await runDriver(
    ["open", siteId, "--json", "--api-url", managementOrigin],
    { browserFailure: true },
  );
  assert.deepEqual(failure, {
    exitCode: 0,
    stdout: `${JSON.stringify({
      ok: true,
      data: { artifactUrl, opened: false },
    })}\n`,
    stderr: "",
    openedUrls: [],
  });
  const humanFailure = await runDriver(
    ["open", siteId, "--api-url", managementOrigin],
    { browserFailure: true },
  );
  assert.deepEqual(humanFailure, {
    exitCode: 8,
    stdout: "",
    stderr:
      "BROWSER_OPEN_FAILED: The operating system did not accept the browser open request.\n",
    openedUrls: [],
  });
  const quietFailure = await runDriver(
    ["open", siteId, "--quiet", "--api-url", managementOrigin],
    { browserFailure: true },
  );
  assert.deepEqual(quietFailure, {
    exitCode: 8,
    stdout: "",
    stderr:
      "BROWSER_OPEN_FAILED: The operating system did not accept the browser open request.\n",
    openedUrls: [],
  });

  for (const argv of [
    ["open", siteId, "--api-url", managementOrigin],
    ["open", siteId, "--quiet", "--api-url", managementOrigin],
  ]) {
    const childSuccess = await runDriver(argv, {
      browserProcessExitCode: 0,
    });
    assert.deepEqual(childSuccess, {
      exitCode: 0,
      stdout: argv.includes("--quiet")
        ? `${artifactUrl}\n`
        : `Opened ${artifactUrl}\n`,
      stderr: "",
      openedUrls: [],
    });

    const childFailure = await runDriver(argv, {
      browserProcessExitCode: 1,
    });
    assert.deepEqual(childFailure, {
      exitCode: 8,
      stdout: "",
      stderr:
        "BROWSER_OPEN_FAILED: The operating system did not accept the browser open request.\n",
      openedUrls: [],
    });
  }

  const actualLauncherEnvironment = await installBrowserLauncherCommandStub();
  if (actualLauncherEnvironment !== null) {
    for (const mode of [[], ["--quiet"]]) {
      const launcherSuccess = await runBuilt(
        ["open", siteId, ...mode, "--api-url", managementOrigin],
        {
          ...actualLauncherEnvironment,
          PAGE_TEST_BROWSER_EXIT_CODE: "0",
        },
      );
      assert.deepEqual(launcherSuccess, {
        status: 0,
        signal: null,
        stdout: mode.includes("--quiet")
          ? `${artifactUrl}\n`
          : `Opened ${artifactUrl}\n`,
        stderr: "",
      });
    }

    const failureDelays = process.platform === "darwin" ? [0, 300] : [0];
    for (const delayMs of failureDelays) {
      for (const mode of [[], ["--quiet"]]) {
        const launcherFailure = await runBuilt(
          ["open", siteId, ...mode, "--api-url", managementOrigin],
          {
            ...actualLauncherEnvironment,
            PAGE_TEST_BROWSER_EXIT_CODE: "1",
            PAGE_TEST_BROWSER_EXIT_DELAY_MS: String(delayMs),
          },
        );
        assert.deepEqual(launcherFailure, {
          status: 8,
          signal: null,
          stdout: "",
          stderr:
            "BROWSER_OPEN_FAILED: The operating system did not accept the browser open request.\n",
        });
      }
    }

    const launcherLogPath = path.join(
      temporaryDirectory,
      "actual-launcher.log",
    );
    const jsonWithoutLaunch = await runBuilt(
      ["open", siteId, "--json", "--api-url", managementOrigin],
      {
        ...actualLauncherEnvironment,
        PAGE_TEST_BROWSER_EXIT_CODE: "1",
        PAGE_TEST_BROWSER_LOG_PATH: launcherLogPath,
      },
    );
    assert.deepEqual(successfulJson(jsonWithoutLaunch), {
      ok: true,
      data: { artifactUrl, opened: false },
    });
    await assert.rejects(
      access(launcherLogPath),
      (error) => error?.code === "ENOENT",
    );
  }
}

async function installBrowserLauncherCommandStub() {
  const stubSource = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const logPath = process.env.PAGE_TEST_BROWSER_LOG_PATH;
if (logPath) appendFileSync(logPath, process.argv.slice(2).join(" ") + "\\n");
const delayMs = Number(process.env.PAGE_TEST_BROWSER_EXIT_DELAY_MS ?? "0");
const exitCode = Number(process.env.PAGE_TEST_BROWSER_EXIT_CODE ?? "0");
setTimeout(() => process.exit(exitCode), delayMs);
`;

  if (process.platform === "darwin") {
    const directory = path.join(temporaryDirectory, "browser-launcher-bin");
    const commandPath = path.join(directory, "open");
    await mkdir(directory, { recursive: true });
    await writeFile(commandPath, stubSource, { mode: 0o755 });
    await chmod(commandPath, 0o755);
    return { PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}` };
  }
  if (process.platform === "linux") {
    const commandPath = path.resolve(
      installedCliPackageDirectory,
      "../../open/xdg-open",
    );
    await writeFile(commandPath, stubSource, { mode: 0o755 });
    await chmod(commandPath, 0o755);
    return {};
  }
  return null;
}

async function exerciseConfig() {
  let result = await runDriver([
    "config",
    "set",
    "api-url",
    managementOrigin,
    "--json",
  ]);
  assert.equal(result.exitCode, 0);
  result = await runDriver(["config", "get", "api-url", "--json"]);
  assert.equal(JSON.parse(result.stdout).data.source, "user");
  result = await runDriver(["config", "list", "--json"]);
  assert.equal(
    JSON.parse(result.stdout).data.values["api-url"].stored,
    managementOrigin,
  );

  result = await runDriver(["config", "get", "api-url", "--json"], {
    environment: { PAGE_API_URL: "https://environment.example" },
  });
  assert.deepEqual(JSON.parse(result.stdout).data, {
    key: "api-url",
    value: "https://environment.example",
    source: "environment",
  });
  const emptyEnvironment = await runDriver(
    ["config", "get", "api-url", "--json"],
    { environment: { PAGE_API_URL: "" } },
  );
  assert.equal(emptyEnvironment.exitCode, 2);
  assert.deepEqual(JSON.parse(emptyEnvironment.stdout), {
    ok: false,
    error: {
      code: "INVALID_API_URL",
      message:
        "API URL must be an HTTP or HTTPS origin without credentials, path, query, or fragment.",
      details: { value: "" },
    },
  });
  const flag = successfulJson(
    await runBuilt(["list", "--json", "--api-url", managementOrigin], {
      PAGE_API_URL: "https://environment.example",
    }),
  );
  assert.ok(Array.isArray(flag.data.sites));

  const beforeFailure = await readFile(
    path.join(configDirectory, "config.json"),
  );
  const failedReplace = await runDriver(
    ["config", "set", "api-url", "https://replacement.example", "--json"],
    { configFailure: "replace" },
  );
  assert.equal(failedReplace.exitCode, 2);
  assert.deepEqual(
    await readFile(path.join(configDirectory, "config.json")),
    beforeFailure,
  );

  const tombstonePath = path.join(
    configDirectory,
    ".config.json.acceptance.tombstone",
  );
  await writeFile(tombstonePath, '{"apiUrl":"https://old.example"}\n');
  result = await runDriver(["config", "get", "api-url", "--json"]);
  assert.equal(JSON.parse(result.stdout).data.value, managementOrigin);
  assert.equal(
    (await readdir(configDirectory)).includes(path.basename(tombstonePath)),
    false,
  );
  const failedSync = await runDriver(
    ["config", "set", "api-url", "https://sync-failure.example", "--json"],
    { configFailure: "sync" },
  );
  assert.equal(failedSync.exitCode, 2);
  assert.deepEqual(
    await readFile(path.join(configDirectory, "config.json")),
    beforeFailure,
  );

  result = await runDriver(["config", "unset", "api-url", "--json"]);
  assert.equal(JSON.parse(result.stdout).data.removed, true);
  result = await runDriver(["config", "get", "api-url", "--json"]);
  assert.equal(JSON.parse(result.stdout).data.source, "default");
  result = await runDriver(["config", "list", "--json"]);
  assert.equal(JSON.parse(result.stdout).data.values["api-url"].stored, null);
  result = await runDriver(["config", "unset", "api-url", "--json"]);
  assert.equal(JSON.parse(result.stdout).data.removed, false);

  const absentConfigDirectory = path.join(temporaryDirectory, "absent-config");
  const absentUnset = await runDriver(
    ["config", "unset", "api-url", "--json"],
    { configDirectory: absentConfigDirectory },
  );
  assert.equal(JSON.parse(absentUnset.stdout).data.removed, false);
  await assertPathMissing(absentConfigDirectory);

  const malformedBytes = "{not-json\n";
  await mkdir(configDirectory, { recursive: true });
  await writeFile(path.join(configDirectory, "config.json"), malformedBytes);
  const malformedUnset = await runDriver([
    "config",
    "unset",
    "api-url",
    "--json",
  ]);
  assert.equal(malformedUnset.exitCode, 2);
  assert.equal(JSON.parse(malformedUnset.stdout).error.code, "CONFIG_INVALID");
  assert.equal(
    await readFile(path.join(configDirectory, "config.json"), "utf8"),
    malformedBytes,
  );
}

async function exerciseErrors(directoryPath) {
  expectJsonError(
    await runBuilt([
      "deploy",
      directoryPath,
      "--days",
      "1",
      "--forever",
      "--json",
    ]),
    2,
    "USAGE_ERROR",
  );
  expectJsonError(
    await runBuilt([
      "show",
      "99999999-9999-4999-8999-999999999999",
      "--json",
      "--api-url",
      managementOrigin,
    ]),
    3,
    "SITE_NOT_FOUND",
  );
  const unreachableApiUrl = "http://127.0.0.1:1";
  const networkJson = await runBuilt([
    "list",
    "--json",
    "--api-url",
    unreachableApiUrl,
  ]);
  assert.deepEqual(networkJson, {
    status: 6,
    signal: null,
    stdout: `${JSON.stringify({
      ok: false,
      error: {
        code: "NETWORK_ERROR",
        message: "The Management API could not be reached.",
        details: { apiUrl: unreachableApiUrl },
      },
    })}\n`,
    stderr: "",
  });
  const networkHuman = await runBuilt([
    "open",
    "99999999-9999-4999-8999-999999999999",
    "--api-url",
    unreachableApiUrl,
  ]);
  assert.deepEqual(networkHuman, {
    status: 6,
    signal: null,
    stdout: "",
    stderr: "NETWORK_ERROR: The Management API could not be reached.\n",
  });
  const networkQuiet = await runBuilt([
    "open",
    "99999999-9999-4999-8999-999999999999",
    "--quiet",
    "--api-url",
    unreachableApiUrl,
  ]);
  assert.deepEqual(networkQuiet, networkHuman);
  const unexpected = await runDriver(["config", "get", "api-url", "--json"], {
    configFailure: "unexpected-read",
  });
  assert.equal(unexpected.exitCode, 1);
  assert.deepEqual(JSON.parse(unexpected.stdout), {
    ok: false,
    error: {
      code: "INTERNAL_ERROR",
      message: "The command failed unexpectedly.",
      details: {},
    },
  });
  const reservedAuth = await runDriver(
    ["list", "--json", "--api-url", managementOrigin],
    { credentialFailure: "auth" },
  );
  assert.equal(reservedAuth.exitCode, 5);
  assert.deepEqual(JSON.parse(reservedAuth.stdout), {
    ok: false,
    error: {
      code: "AUTHENTICATION_REQUIRED",
      message: "Authentication is required.",
      details: {},
    },
  });

  const invalidDirectory = path.join(fixtureDirectory, "human-invalid");
  await mkdir(invalidDirectory);
  await writeFile(path.join(invalidDirectory, "asset.js"), "missing index");
  const humanFailure = await runBuilt(["deploy", invalidDirectory]);
  assert.deepEqual(humanFailure, {
    status: 2,
    signal: null,
    stdout: "",
    stderr:
      "ROOT_INDEX_REQUIRED: index.html was not found at the artifact root.\n",
  });
  const quietFailure = await runBuilt(["deploy", invalidDirectory, "--quiet"]);
  assert.deepEqual(quietFailure, humanFailure);
  const jsonFailure = await runBuilt(["deploy", invalidDirectory, "--json"]);
  assert.deepEqual(jsonFailure, {
    status: 2,
    signal: null,
    stdout: `${JSON.stringify({
      ok: false,
      error: {
        code: "ROOT_INDEX_REQUIRED",
        message: "index.html was not found at the artifact root.",
        details: { path: invalidDirectory },
      },
    })}\n`,
    stderr: "",
  });
  const malformedServer = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  await listen(malformedServer);
  try {
    expectJsonError(
      await runBuilt([
        "list",
        "--json",
        "--api-url",
        originOf(malformedServer),
      ]),
      7,
      "MALFORMED_RESPONSE",
    );
  } finally {
    malformedServer.closeAllConnections();
    await closeServer(malformedServer);
  }
}

async function exerciseSignals() {
  const slowDirectory = path.join(fixtureDirectory, "slow-directory");
  await mkdir(path.join(slowDirectory, "assets"), { recursive: true });
  await writeFile(
    path.join(slowDirectory, "index.html"),
    "<!doctype html><p>slow upload</p>",
  );
  await writeFile(
    path.join(slowDirectory, "assets", "random.png"),
    randomBytes(4 * 1024 * 1024),
  );
  const stagingRoot = path.join(tmpdir(), "static-html-publishing-uploads");

  for (const [signal, expectedExitCode, outputOption] of [
    ["SIGINT", 130, "--json"],
    ["SIGTERM", 143, "--json"],
    ["SIGINT", 130, null],
    ["SIGTERM", 143, "--quiet"],
  ]) {
    const signalRoot = path.join(
      temporaryDirectory,
      `signal-${signal.toLowerCase()}-${outputOption ?? "human"}`,
    );
    const signalDataDirectory = path.join(signalRoot, "data");
    const signalHarness = await startApplication(
      new MutableClock("2026-08-19T12:00:00.000Z"),
      signalDataDirectory,
    );
    const baselineStagingEntries = await directoryEntriesOrEmpty(stagingRoot);
    const proxy = await startThrottledMutationProxy(
      signalHarness.managementOrigin,
    );
    try {
      const argv = ["deploy", slowDirectory, "--api-url", proxy.origin];
      if (outputOption !== null) {
        argv.push(outputOption);
      }
      const child = spawnBuilt(argv);
      await withTimeout(
        proxy.firstChunkForwarded,
        5_000,
        `${signal} upload did not arrive`,
      );
      await waitUntil(
        async () =>
          await hasNonemptyNewStagedUpload(stagingRoot, baselineStagingEntries),
        5_000,
        `${signal} did not reach the real Management staging boundary`,
      );
      child.kill(signal);
      const result = await collectChild(child, 5_000);
      assert.equal(result.status, expectedExitCode);
      assert.equal(result.signal, null);
      if (outputOption === "--json") {
        assert.equal(result.stderr, "");
        assert.deepEqual(JSON.parse(result.stdout), {
          ok: false,
          error: {
            code: "INTERRUPTED",
            message: "The command was interrupted.",
            details: {},
          },
        });
      } else {
        assert.equal(result.stdout, "");
        assert.equal(
          result.stderr,
          "INTERRUPTED: The command was interrupted.\n",
        );
      }
      await withTimeout(
        proxy.requestSettled,
        5_000,
        `${signal} proxied request did not settle`,
      );
      await waitUntil(
        async () =>
          arraysEqual(
            await directoryEntriesOrEmpty(stagingRoot),
            baselineStagingEntries,
          ),
        5_000,
        `${signal} left Management staging data`,
      );
      assert.deepEqual(signalHarness.application.repository.list(), []);
      assert.equal(
        signalHarness.application.database
          .prepare("SELECT COUNT(*) AS count FROM sites")
          .get().count,
        0,
      );
      assert.equal(
        signalHarness.application.database
          .prepare("SELECT COUNT(*) AS count FROM deployments")
          .get().count,
        0,
      );
      assert.deepEqual(
        await directoryEntriesOrEmpty(
          path.join(signalDataDirectory, "artifacts"),
        ),
        [],
      );
      assert.deepEqual(
        await directoryEntriesOrEmpty(path.join(signalDataDirectory, "tmp")),
        [],
      );
      assert.deepEqual(
        (await readdir(childTemporaryDirectory)).filter((name) =>
          name.startsWith("openpage-"),
        ),
        [],
      );
      assert.throws(
        () => process.kill(child.pid, 0),
        (error) => error?.code === "ESRCH",
      );
    } finally {
      await proxy.close();
      await closeApplicationAndProxy(
        signalHarness.application,
        signalHarness.artifactProxy,
      );
    }
  }
}

async function startApplication(
  serviceClock,
  dataDirectory = path.join(temporaryDirectory, "data"),
) {
  let targetOrigin;
  const proxy = createServer((request, response) => {
    if (targetOrigin === undefined || request.url === undefined) {
      response.writeHead(503).end();
      return;
    }
    const upstream = httpRequest(
      new URL(request.url, targetOrigin),
      { method: request.method, headers: request.headers },
      (upstreamResponse) => {
        response.writeHead(
          upstreamResponse.statusCode ?? 500,
          upstreamResponse.headers,
        );
        upstreamResponse.pipe(response);
      },
    );
    upstream.on("error", (error) => response.destroy(error));
    request.pipe(upstream);
  });
  await listen(proxy);
  const publicArtifactOrigin = originOf(proxy);
  const config = loadConfig(
    {
      NODE_ENV: "production",
      APP_DATA_DIR: dataDirectory,
      MANAGEMENT_HOST: "127.0.0.1",
      MANAGEMENT_PORT: "3000",
      MANAGEMENT_PUBLIC_URL: "http://management.invalid",
      ARTIFACT_HOST: "127.0.0.1",
      ARTIFACT_PORT: "3001",
      ARTIFACT_PUBLIC_BASE_URL: publicArtifactOrigin,
    },
    workspaceDirectory,
  );
  const app = await createApplication(
    config,
    { migrationsDirectory, webDistributionDirectory },
    {
      clock: serviceClock,
      retentionTimer: {
        setInterval: () => Symbol("inert"),
        clearInterval() {},
      },
      retentionLogger: { error() {}, info() {} },
      structuredLogger: { write: (event) => operationalEvents.push(event) },
    },
  );
  targetOrigin = await app.artifactServer.listen({
    host: "127.0.0.1",
    port: 0,
  });
  const management = await app.managementServer.listen({
    host: "127.0.0.1",
    port: 0,
  });
  return {
    application: app,
    artifactOrigin: publicArtifactOrigin,
    artifactProxy: proxy,
    managementOrigin: management,
  };
}

function assertAuditUnavailableLog(requestId) {
  const matches = operationalEvents.filter(
    (event) =>
      event.event === "request.completed" && event.requestId === requestId,
  );
  assert.equal(matches.length, 1);
  const [event] = matches;
  assert.equal(event.level, "info");
  assert.equal(event.component, "audit");
  assert.equal(event.retryable, true);
  assert.equal(event.operation, "listAuditEvents");
  assert.equal(event.outcome, "failed");
  assert.equal(event.errorCode, "AUDIT_QUERY_TEMPORARILY_UNAVAILABLE");
  assert.equal(event.statusClass, "5xx");
  assert.equal(event.method, "GET");
  assert.match(event.correlationId, /^[0-9a-f-]{36}$/u);
  assert.ok(event.durationMs >= 0);
}

function runBuilt(argv, environment = {}) {
  return collectChild(spawnBuilt(argv, environment), 35_000);
}

function spawnBuilt(argv, environment = {}) {
  const env = childEnvironment(environment);
  if (!("PAGE_API_URL" in environment)) {
    delete env.PAGE_API_URL;
  }
  return spawn(installedCli, argv, {
    cwd: fixtureDirectory,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function childEnvironment(environment = {}) {
  return {
    ...process.env,
    ...environment,
    HOME: homeDirectory,
    XDG_CONFIG_HOME: path.join(temporaryDirectory, "config"),
    TMPDIR: childTemporaryDirectory,
  };
}

function isolatedNpmEnvironment() {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.toLowerCase().startsWith("npm_config_"),
    ),
  );
  return {
    ...environment,
    HOME: homeDirectory,
    npm_config_cache: path.join(temporaryDirectory, "npm-cache"),
    npm_config_userconfig: path.join(temporaryDirectory, "npmrc"),
  };
}

async function collectChild(child, timeoutMilliseconds) {
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
  const { status, signal } = await withTimeout(
    new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (status, signal) => resolve({ status, signal }));
    }),
    timeoutMilliseconds,
    "built CLI did not exit within the bounded timeout",
  ).catch((error) => {
    child.kill("SIGKILL");
    throw error;
  });
  return { status, signal, stdout, stderr };
}

async function runDriver(argv, options = {}) {
  const payload = {
    argv,
    configDirectory,
    cwd: fixtureDirectory,
    environment: options.environment ?? {},
    ...options,
  };
  const result = await runProcess(process.execPath, [builtDriver], {
    ...process.env,
    PAGE_DRIVER_CLI_PACKAGE_DIRECTORY: installedCliPackageDirectory,
    PAGE_DRIVER_PAYLOAD: JSON.stringify(payload),
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function runProcess(command, argv, environment) {
  const child = spawn(command, argv, {
    cwd: workspaceDirectory,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return await collectChild(child, 10_000);
}

function successfulJson(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, "");
  const document = JSON.parse(result.stdout);
  assert.equal(document.ok, true);
  return document;
}

function auditJson(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, "");
  const document = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(document).sort(), ["events", "nextCursor"]);
  return document;
}

function expectJsonError(result, exitCode, errorCode) {
  assert.equal(result.status, exitCode, result.stderr || result.stdout);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim().split("\n").length, 1);
  const document = JSON.parse(result.stdout);
  assert.equal(document.ok, false);
  assert.equal(document.error.code, errorCode);
  assert.equal(typeof document.error.details, "object");
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

async function startDelayedMutationProxy(targetOrigin) {
  let arrived;
  const mutationArrived = new Promise((resolve) => (arrived = resolve));
  let release;
  const released = new Promise((resolve) => (release = resolve));
  let delayed = false;
  const server = createServer((request, response) => {
    if (
      !delayed &&
      request.method === "POST" &&
      request.url?.endsWith("/deployments")
    ) {
      delayed = true;
      arrived();
      released.then(() => forward(request, response, targetOrigin));
      return;
    }
    forward(request, response, targetOrigin);
  });
  await listen(server);
  return {
    origin: originOf(server),
    mutationArrived,
    releaseMutation: release,
    async close() {
      server.closeAllConnections();
      await closeServer(server);
    },
  };
}

async function startThrottledMutationProxy(targetOrigin) {
  let resolveFirstChunk;
  const firstChunkForwarded = new Promise(
    (resolve) => (resolveFirstChunk = resolve),
  );
  let resolveSettled;
  const requestSettled = new Promise((resolve) => (resolveSettled = resolve));
  let activeUpstream;
  const server = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/api/sites") {
      let incomingClosed = false;
      let upstreamClosed = false;
      let hasForwardedChunk = false;
      let resumeTimer;
      const settleIfComplete = () => {
        if (incomingClosed && upstreamClosed) {
          resolveSettled();
        }
      };
      const upstream = httpRequest(
        new URL(request.url, targetOrigin),
        { method: request.method, headers: request.headers },
        (upstreamResponse) => {
          response.writeHead(
            upstreamResponse.statusCode ?? 500,
            upstreamResponse.headers,
          );
          upstreamResponse.pipe(response);
        },
      );
      activeUpstream = upstream;
      upstream.on("error", () => {
        if (!response.destroyed) {
          response.destroy();
        }
      });
      upstream.once("close", () => {
        upstreamClosed = true;
        settleIfComplete();
      });
      request.on("data", (chunk) => {
        upstream.write(chunk);
        request.pause();
        if (!hasForwardedChunk) {
          hasForwardedChunk = true;
          resolveFirstChunk();
        }
        resumeTimer = setTimeout(() => request.resume(), 100);
      });
      const closeIncoming = () => {
        if (incomingClosed) {
          return;
        }
        incomingClosed = true;
        clearTimeout(resumeTimer);
        upstream.destroy();
        settleIfComplete();
      };
      request.once("aborted", closeIncoming);
      request.once("close", closeIncoming);
      request.on("error", closeIncoming);
      response.on("error", () => undefined);
      return;
    }
    forward(request, response, targetOrigin);
  });
  await listen(server);
  return {
    origin: originOf(server),
    firstChunkForwarded,
    requestSettled,
    async close() {
      activeUpstream?.destroy();
      server.closeAllConnections();
      await withTimeout(
        closeServer(server),
        5_000,
        "throttling proxy did not close within the bounded timeout",
      );
    },
  };
}

function forward(request, response, targetOrigin) {
  if (request.url === undefined) {
    response.writeHead(400).end();
    return;
  }
  const upstream = httpRequest(
    new URL(request.url, targetOrigin),
    { method: request.method, headers: request.headers },
    (upstreamResponse) => {
      response.writeHead(
        upstreamResponse.statusCode ?? 500,
        upstreamResponse.headers,
      );
      upstreamResponse.pipe(response);
    },
  );
  upstream.on("error", (error) => response.destroy(error));
  request.pipe(upstream);
}

function mapArtifactUrl(publicUrl) {
  const parsed = new URL(publicUrl);
  return new URL(parsed.pathname, artifactOrigin);
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

async function closeApplicationAndProxy(activeApplication, proxy) {
  if (activeApplication === undefined && proxy === undefined) {
    return;
  }
  activeApplication?.managementServer.server.closeAllConnections();
  activeApplication?.artifactServer.server.closeAllConnections();
  proxy?.closeAllConnections();
  const closing = Promise.all([
    activeApplication?.close() ?? Promise.resolve(),
    proxy === undefined
      ? Promise.resolve()
      : new Promise((resolve) => proxy.close(resolve)),
  ]);
  try {
    await withTimeout(
      closing,
      5_000,
      "application listeners did not drain within the bounded timeout",
    );
  } catch (error) {
    activeApplication?.managementServer.server.closeAllConnections();
    activeApplication?.artifactServer.server.closeAllConnections();
    proxy?.closeAllConnections();
    await withTimeout(
      closing,
      2_000,
      "application listeners remained open after force close",
    );
    throw error;
  }
}

async function directoryEntriesOrEmpty(directory) {
  try {
    return (await readdir(directory)).sort();
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function hasNonemptyNewStagedUpload(stagingRoot, baselineEntries) {
  const baseline = new Set(baselineEntries);
  const currentEntries = await directoryEntriesOrEmpty(stagingRoot);
  for (const entry of currentEntries) {
    if (baseline.has(entry)) {
      continue;
    }
    try {
      const uploadStats = await stat(
        path.join(stagingRoot, entry, "upload.bin"),
      );
      if (uploadStats.size > 0) {
        return true;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
  }
  return false;
}

function arraysEqual(left, right) {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

async function waitUntil(predicate, timeoutMilliseconds, message) {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(message);
}

async function assertPathMissing(targetPath) {
  await assert.rejects(lstat(targetPath), (error) => error?.code === "ENOENT");
}

function originOf(server) {
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function withTimeout(promise, milliseconds, message) {
  let timeout;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function createZip(entries) {
  const localRecords = [];
  const centralRecords = [];
  let localOffset = 0;
  for (const entry of entries) {
    const filename = Buffer.from(entry.name, "utf8");
    const content = Buffer.from(entry.content, "utf8");
    const compressed = deflateRawSync(content);
    const checksum = crc32(content);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(content.length, 22);
    localHeader.writeUInt16LE(filename.length, 26);
    const local = Buffer.concat([localHeader, filename, compressed]);
    localRecords.push(local);
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(content.length, 24);
    centralHeader.writeUInt16LE(filename.length, 28);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralRecords.push(Buffer.concat([centralHeader, filename]));
    localOffset += local.length;
  }
  const centralDirectory = Buffer.concat(centralRecords);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localRecords, centralDirectory, end]);
}

function crc32(input) {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
