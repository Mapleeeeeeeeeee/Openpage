import { spawn } from "node:child_process";
import {
  createServer as createHttpServer,
  request as createHttpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  siteDetailResponseSchema,
  type SiteDetailResponse,
} from "@static-html-publishing/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { ZipFile } from "yazl";

import {
  createApplication,
  type Application,
  type ApplicationPaths,
} from "../../server/src/app.js";
import { loadConfig } from "../../server/src/config.js";
import { runCli, type RunCliDependencies } from "../src/cli.js";

type CliResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

type BuiltCliResult = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

type RealCliHarness = {
  application: Application;
  artifactOrigin: string;
  dataDirectory: string;
  managementOrigin: string;
  rootDirectory: string;
  close(): Promise<void>;
};

type DelayedMutationProxy = {
  origin: string;
  mutationArrived: Promise<void>;
  releaseMutation(): void;
  close(): Promise<void>;
};

type RecordingProxy = {
  origin: string;
  requests: Array<{ method: string; path: string }>;
  close(): Promise<void>;
};

const migrationsDirectory = fileURLToPath(
  new URL("../../../migrations", import.meta.url),
);
const builtCli = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const harnesses = new Set<RealCliHarness>();

afterEach(async () => {
  await Promise.allSettled(
    [...harnesses].map(async (harness) => harness.close()),
  );
  harnesses.clear();
});

describe("page CLI real user journeys", () => {
  it("deploys a directory as a new UUID Site without project-local state", async () => {
    const harness = await startRealCliHarness();
    const projectDirectory = path.join(harness.rootDirectory, "project");
    const distributionDirectory = path.join(projectDirectory, "dist");
    await mkdir(path.join(distributionDirectory, "assets"), {
      recursive: true,
    });
    await writeFile(
      path.join(distributionDirectory, "index.html"),
      '<!doctype html><script src="assets/app.js"></script><p>directory-v1</p>',
    );
    await writeFile(
      path.join(distributionDirectory, "assets", "app.js"),
      "window.ready = true;",
    );

    const result = await run(
      ["deploy", "dist", "--json", "--api-url", harness.managementOrigin],
      { cwd: projectDirectory },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const site = parseDeployResult(result).site;
    expect(site).toMatchObject({
      id: site.id,
      name: site.id,
      slug: site.id,
      retention: { mode: "forever" },
      lifecycle: { status: "active", expiresAt: null },
      deployments: [
        expect.objectContaining({
          versionNumber: 1,
          label: "Initial deployment",
          sourceKind: "zip",
          sourceFilename: "artifact.zip",
          fileCount: 2,
          isActive: true,
        }),
      ],
    });
    expect(site.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(site.artifactUrl).toBe(`${harness.artifactOrigin}/s/${site.id}/`);
    expect(await (await fetch(site.artifactUrl)).text()).toContain(
      "directory-v1",
    );
    expect(
      await (await fetch(new URL("assets/app.js", site.artifactUrl))).text(),
    ).toBe("window.ready = true;");
    await expect(
      stat(path.join(projectDirectory, ".openpage.json")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });

    const directHtml = path.join(projectDirectory, "direct-report.html");
    await writeFile(directHtml, "<!doctype html><p>direct-html</p>");
    const htmlSite = parseDeployResult(
      await run(
        ["deploy", directHtml, "--json", "--api-url", harness.managementOrigin],
        { cwd: projectDirectory },
      ),
    ).site;
    expect(htmlSite.deployments[0]).toMatchObject({
      sourceKind: "html",
      sourceFilename: "direct-report.html",
    });

    const directZip = path.join(projectDirectory, "direct-report.zip");
    await writeFile(
      directZip,
      await createZip([
        { name: "index.html", content: "<!doctype html><p>direct-zip</p>" },
      ]),
    );
    const zipSite = parseDeployResult(
      await run(
        ["deploy", directZip, "--json", "--api-url", harness.managementOrigin],
        { cwd: projectDirectory },
      ),
    ).site;
    expect(zipSite.deployments[0]).toMatchObject({
      sourceKind: "zip",
      sourceFilename: "direct-report.zip",
    });
  });

  it("keeps Management and Artifact routes isolated on their own origins", async () => {
    const harness = await startRealCliHarness();
    const sourcePath = path.join(
      harness.rootDirectory,
      "origin-isolation.html",
    );
    await writeFile(
      sourcePath,
      "<!doctype html><p>origin-isolation-marker</p>",
    );
    const site = parseDeployResult(
      await run([
        "deploy",
        sourcePath,
        "--json",
        "--api-url",
        harness.managementOrigin,
      ]),
    ).site;

    const artifactManagement = await fetch(
      new URL("/api/sites", harness.artifactOrigin),
    );
    expect(artifactManagement.status).toBe(404);
    expect(await artifactManagement.text()).toBe("");

    for (const managementPath of [
      `/s/${site.slug}/`,
      `/s/${site.slug}/nested/asset.js`,
    ]) {
      const response = await fetch(
        new URL(managementPath, harness.managementOrigin),
      );
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("origin-isolation-marker");
    }

    const managementRobots = await fetch(
      new URL("/robots.txt", harness.managementOrigin),
    );
    expect(managementRobots.status).toBe(404);
    const artifactRobots = await fetch(
      new URL("/robots.txt", harness.artifactOrigin),
    );
    expect(artifactRobots.status).toBe(200);
    expect(await artifactRobots.text()).toBe("User-agent: *\nDisallow: /\n");
    expect(await (await fetch(site.artifactUrl)).text()).toContain(
      "origin-isolation-marker",
    );
  });

  it("rejects a production Artifact URL against staging before any mutation", async () => {
    const production = await startRealCliHarness();
    const staging = await startRealCliHarness();
    const sourcePath = path.join(staging.rootDirectory, "same-slug.html");
    const updatePath = path.join(staging.rootDirectory, "same-slug-v2.html");
    await writeFile(sourcePath, "<!doctype html><p>initial</p>");
    await writeFile(updatePath, "<!doctype html><p>current-origin-update</p>");

    const createIn = async (
      harness: RealCliHarness,
    ): Promise<SiteDetailResponse> => {
      const form = new FormData();
      form.set("name", "Same slug");
      form.set("slug", "same-slug");
      form.set(
        "artifact",
        new File([await readFile(sourcePath)], "same-slug.html", {
          type: "text/html",
        }),
      );
      const response = await fetch(
        new URL("/api/sites", harness.managementOrigin),
        {
          method: "POST",
          body: form,
        },
      );
      expect(response.status).toBe(201);
      return siteDetailResponseSchema.parse(await response.json());
    };

    const productionSite = await createIn(production);
    const stagingSite = await createIn(staging);
    const currentShow = await runBuilt([
      "show",
      stagingSite.artifactUrl,
      "--json",
      "--api-url",
      staging.managementOrigin,
    ]);
    expect(currentShow.status).toBe(0);

    const currentDeploy = await runBuilt([
      "deploy",
      updatePath,
      "--to",
      stagingSite.artifactUrl,
      "--json",
      "--api-url",
      staging.managementOrigin,
    ]);
    expect(currentDeploy.status).toBe(0);
    const beforeForeignCommands = staging.application.repository.findDetailById(
      stagingSite.id,
    );
    expect(beforeForeignCommands?.deployments).toHaveLength(2);

    const commands = [
      ["show", productionSite.artifactUrl],
      ["deploy", sourcePath, "--to", productionSite.artifactUrl],
      ["rollback", productionSite.artifactUrl, "1"],
      ["delete", productionSite.artifactUrl, "--yes"],
    ];
    const recordingProxy = await startRecordingProxy(staging.managementOrigin);
    try {
      for (const command of commands) {
        const result = await runBuilt([
          ...command,
          "--json",
          "--api-url",
          recordingProxy.origin,
        ]);
        expect(result.status).toBe(2);
        expect(JSON.parse(result.stdout)).toMatchObject({
          ok: false,
          error: { code: "INVALID_SITE_TARGET" },
        });
      }
      expect(recordingProxy.requests).toEqual(
        commands.map(() => ({
          method: "GET",
          path: "/api/sites/by-slug/same-slug",
        })),
      );
    } finally {
      await recordingProxy.close();
    }

    expect(
      staging.application.repository.findDetailById(stagingSite.id),
    ).toEqual(beforeForeignCommands);
    expect(
      production.application.repository.findDetailById(productionSite.id),
    ).toMatchObject({
      activeDeploymentId: productionSite.activeDeploymentId,
      deployments: [{ versionNumber: 1, isActive: true }],
    });
  }, 15_000);

  it("rejects a stale client without residue and lets force bypass only CAS", async () => {
    const harness = await startRealCliHarness();
    const sourceDirectory = path.join(harness.rootDirectory, "cas-sources");
    await mkdir(sourceDirectory, { recursive: true });
    const firstPath = path.join(sourceDirectory, "first.html");
    const clientAPath = path.join(sourceDirectory, "client-a.html");
    const clientBPath = path.join(sourceDirectory, "client-b.html");
    await writeFile(firstPath, "<!doctype html><p>v1</p>");
    await writeFile(clientAPath, "<!doctype html><p>client-a</p>");
    await writeFile(clientBPath, "<!doctype html><p>client-b</p>");
    const created = parseDeployResult(
      await run([
        "deploy",
        firstPath,
        "--days",
        "14",
        "--json",
        "--api-url",
        harness.managementOrigin,
      ]),
    ).site;

    let resolvedClients = 0;
    let releaseResolvedClients!: () => void;
    const bothClientsResolved = new Promise<void>((resolve) => {
      releaseResolvedClients = resolve;
    });
    let releaseClientBMutation!: () => void;
    const clientAMutated = new Promise<void>((resolve) => {
      releaseClientBMutation = resolve;
    });
    const clientTransport =
      (waitForClientA: boolean) =>
      async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === `/api/sites/${created.id}`) {
          const response = await fetch(input, init);
          resolvedClients += 1;
          if (resolvedClients === 2) {
            releaseResolvedClients();
          }
          await bothClientsResolved;
          return response;
        }
        if (method === "POST" && url.pathname.endsWith("/deployments")) {
          if (waitForClientA) {
            await clientAMutated;
            return await fetch(input, init);
          }
          const response = await fetch(input, init);
          releaseClientBMutation();
          return response;
        }
        return await fetch(input, init);
      };

    const [clientA, clientB] = await Promise.all([
      run(
        [
          "deploy",
          clientAPath,
          "--to",
          created.id,
          "--label",
          "Client A",
          "--json",
          "--api-url",
          harness.managementOrigin,
        ],
        { fetchTransport: clientTransport(false) },
      ),
      run(
        [
          "deploy",
          clientBPath,
          "--to",
          created.id,
          "--label",
          "Client B",
          "--json",
          "--api-url",
          harness.managementOrigin,
        ],
        { fetchTransport: clientTransport(true) },
      ),
    ]);

    expect(clientA.exitCode).toBe(0);
    expect(clientB.exitCode).toBe(4);
    expect(JSON.parse(clientB.stdout)).toMatchObject({
      ok: false,
      error: { code: "STALE_DEPLOYMENT" },
    });
    const afterConflict = harness.application.repository.findDetailById(
      created.id,
    );
    expect(afterConflict?.deployments).toHaveLength(2);
    expect(
      afterConflict?.deployments.map((deployment) => deployment.label),
    ).toEqual(["Client A", "Initial deployment"]);
    expect(
      await readdir(path.join(harness.dataDirectory, "artifacts", created.id)),
    ).toHaveLength(2);

    const forced = await run([
      "deploy",
      clientBPath,
      "--to",
      created.id,
      "--force",
      "--label",
      "Forced B",
      "--json",
      "--api-url",
      harness.managementOrigin,
    ]);
    expect(forced.exitCode).toBe(0);
    const forcedSite = parseDeployResult(forced).site;
    expect(forcedSite).toMatchObject({
      id: created.id,
      artifactUrl: created.artifactUrl,
    });
    expect(forcedSite.deployments).toHaveLength(3);
    expect(forcedSite.deployments[0]).toMatchObject({
      versionNumber: 3,
      label: "Forced B",
      isActive: true,
    });

    const unsafeDirectory = path.join(sourceDirectory, "unsafe-directory");
    await mkdir(unsafeDirectory);
    await writeFile(path.join(unsafeDirectory, "asset.js"), "not an index");
    let unsafeRequestCount = 0;
    const unsafePreflight = await run(
      [
        "deploy",
        unsafeDirectory,
        "--to",
        created.id,
        "--force",
        "--json",
        "--api-url",
        harness.managementOrigin,
      ],
      {
        fetchTransport: async (input, init) => {
          unsafeRequestCount += 1;
          return await fetch(input, init);
        },
      },
    );
    expect(unsafePreflight).toMatchObject({ exitCode: 2, stderr: "" });
    expect(JSON.parse(unsafePreflight.stdout)).toMatchObject({
      ok: false,
      error: { code: "ROOT_INDEX_REQUIRED" },
    });
    expect(unsafeRequestCount).toBe(0);
    expect(
      harness.application.repository.findDetailById(created.id)?.deployments,
    ).toHaveLength(3);

    harness.application.repository.expireDueSites({
      expiredAt: "2100-01-01T00:00:00.000Z",
      purgeAfter: "2100-01-04T00:00:00.000Z",
      audit: {
        occurredAt: Date.parse("2100-01-01T00:00:00.000Z"),
        requestId: null,
        correlationId: "00000000-0000-4000-8000-00000000a004",
        actor: { type: "system", id: null },
      },
    });
    const beforeExpiredForce = harness.application.repository.findDetailById(
      created.id,
    );
    const expiredForce = await run([
      "deploy",
      clientAPath,
      "--to",
      created.id,
      "--force",
      "--json",
      "--api-url",
      harness.managementOrigin,
    ]);
    expect(expiredForce.exitCode).toBe(7);
    expect(JSON.parse(expiredForce.stdout)).toMatchObject({
      ok: false,
      error: { code: "SITE_EXPIRED" },
    });
    expect(harness.application.repository.findDetailById(created.id)).toEqual(
      beforeExpiredForce,
    );
    expect(
      await readdir(path.join(harness.dataDirectory, "artifacts", created.id)),
    ).toHaveLength(3);
  });

  it("returns an exact stale conflict from a built page child without residue", async () => {
    const harness = await startRealCliHarness();
    const sourceDirectory = path.join(
      harness.rootDirectory,
      "built-cas-sources",
    );
    await mkdir(sourceDirectory, { recursive: true });
    const initialPath = path.join(sourceDirectory, "initial.html");
    const winnerPath = path.join(sourceDirectory, "winner.html");
    const stalePath = path.join(sourceDirectory, "stale.html");
    await writeFile(initialPath, "<!doctype html><p>initial</p>");
    await writeFile(winnerPath, "<!doctype html><p>winner</p>");
    await writeFile(stalePath, "<!doctype html><p>stale</p>");
    const created = parseDeployResult(
      await run([
        "deploy",
        initialPath,
        "--json",
        "--api-url",
        harness.managementOrigin,
      ]),
    ).site;
    const staleExpectedActiveDeploymentId = created.activeDeploymentId;
    const proxy = await startDelayedMutationProxy(harness.managementOrigin);
    try {
      const staleChild = runBuilt([
        "deploy",
        stalePath,
        "--to",
        created.id,
        "--label",
        "Stale child",
        "--json",
        "--api-url",
        proxy.origin,
      ]);
      await withTimeout(
        proxy.mutationArrived,
        5_000,
        "Built page child did not reach the delayed mutation",
      );

      const winner = parseDeployResult(
        await run([
          "deploy",
          winnerPath,
          "--to",
          created.id,
          "--label",
          "Winning client",
          "--json",
          "--api-url",
          harness.managementOrigin,
        ]),
      ).site;
      const stateAfterWinner = harness.application.repository.findDetailById(
        created.id,
      );
      const filesAfterWinner = await readdir(
        path.join(harness.dataDirectory, "artifacts", created.id),
      );

      proxy.releaseMutation();
      const staleResult = await staleChild;
      expect(staleResult.status).toBe(4);
      expect(staleResult.signal).toBeNull();
      expect(staleResult.stderr).toBe("");
      expect(staleResult.stdout.trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(staleResult.stdout)).toEqual({
        ok: false,
        error: {
          code: "STALE_DEPLOYMENT",
          message: `Site '${created.id}' has changed since the deployment started`,
          details: {
            expectedActiveDeploymentId: staleExpectedActiveDeploymentId,
            actualActiveDeploymentId: winner.activeDeploymentId,
            requestId: expect.stringMatching(/^req-[0-9a-z]+$/u),
          },
        },
      });
      expect(harness.application.repository.findDetailById(created.id)).toEqual(
        stateAfterWinner,
      );
      expect(
        await readdir(
          path.join(harness.dataDirectory, "artifacts", created.id),
        ),
      ).toEqual(filesAfterWinner);
      expect(stateAfterWinner?.deployments).toHaveLength(2);
      expect(
        stateAfterWinner?.deployments.map((deployment) => ({
          label: deployment.label,
          sourceFilename: deployment.sourceFilename,
        })),
      ).toEqual([
        { label: "Winning client", sourceFilename: "winner.html" },
        { label: "Initial deployment", sourceFilename: "initial.html" },
      ]);
    } finally {
      proxy.releaseMutation();
      await proxy.close();
    }
  });

  it("chains JSON output into history and rolls back without creating a version", async () => {
    const harness = await startRealCliHarness();
    const sources = path.join(harness.rootDirectory, "version-sources");
    await mkdir(sources, { recursive: true });
    for (const version of [1, 2, 3]) {
      await writeFile(
        path.join(sources, `v${version}.html`),
        `<!doctype html><p>version-${version}</p>`,
      );
    }
    const created = parseDeployResult(
      await run([
        "deploy",
        path.join(sources, "v1.html"),
        "--json",
        "--api-url",
        harness.managementOrigin,
      ]),
    ).site;
    await run([
      "deploy",
      path.join(sources, "v2.html"),
      "--to",
      created.artifactUrl,
      "--label",
      "Second release",
      "--json",
      "--api-url",
      harness.managementOrigin,
    ]);
    await run([
      "deploy",
      path.join(sources, "v3.html"),
      "--to",
      created.id,
      "--json",
      "--api-url",
      harness.managementOrigin,
    ]);

    const history = await run([
      "history",
      created.id,
      "--json",
      "--api-url",
      harness.managementOrigin,
    ]);
    expect(history.exitCode).toBe(0);
    expect(JSON.parse(history.stdout)).toMatchObject({
      ok: true,
      data: {
        siteId: created.id,
        artifactUrl: created.artifactUrl,
        deployments: [
          { versionNumber: 3, label: "Deployment 3", isActive: true },
          { versionNumber: 2, label: "Second release", isActive: false },
          { versionNumber: 1, label: "Initial deployment", isActive: false },
        ],
      },
    });
    const deploymentIds = harness.application.repository
      .findDetailById(created.id)
      ?.deployments.map((deployment) => deployment.id);

    const rollback = await run([
      "rollback",
      created.artifactUrl,
      "2",
      "--json",
      "--api-url",
      harness.managementOrigin,
    ]);
    expect(rollback.exitCode).toBe(0);
    const rolledBack = JSON.parse(rollback.stdout) as {
      data: { site: SiteDetailResponse };
    };
    expect(rolledBack.data.site.deployments).toHaveLength(3);
    expect(
      rolledBack.data.site.deployments.find((item) => item.isActive),
    ).toMatchObject({
      versionNumber: 2,
      label: "Second release",
    });
    expect(
      harness.application.repository
        .findDetailById(created.id)
        ?.deployments.map((deployment) => deployment.id),
    ).toEqual(deploymentIds);
    expect(await (await fetch(created.artifactUrl)).text()).toContain(
      "version-2",
    );

    const chainedShow = await run([
      "show",
      rolledBack.data.site.id,
      "--json",
      "--api-url",
      harness.managementOrigin,
    ]);
    expect(chainedShow.exitCode).toBe(0);
    expect(JSON.parse(chainedShow.stdout)).toMatchObject({
      ok: true,
      data: {
        site: {
          id: created.id,
          activeDeploymentId: rolledBack.data.site.activeDeploymentId,
        },
      },
    });
  });

  it("keeps built-binary JSON output chainable for success and common failures", async () => {
    const harness = await startRealCliHarness();
    const sourceDirectory = path.join(harness.rootDirectory, "built-sources");
    const validDirectory = path.join(sourceDirectory, "valid");
    const invalidDirectory = path.join(sourceDirectory, "invalid");
    await mkdir(validDirectory, { recursive: true });
    await mkdir(invalidDirectory, { recursive: true });
    await writeFile(
      path.join(validDirectory, "index.html"),
      "<!doctype html><p>built-cli</p>",
    );
    await writeFile(path.join(invalidDirectory, "asset.js"), "missing index");

    const deployed = await runBuilt([
      "deploy",
      validDirectory,
      "--json",
      "--api-url",
      harness.managementOrigin,
    ]);
    expect(deployed.status).toBe(0);
    expect(deployed.stderr).toBe("");
    expect(deployed.stdout.trim().split("\n")).toHaveLength(1);
    const deployedDocument = JSON.parse(deployed.stdout) as {
      data: { site: { id: string } };
    };

    const shown = await runBuilt([
      "show",
      deployedDocument.data.site.id,
      "--json",
      "--api-url",
      harness.managementOrigin,
    ]);
    expect(shown.status).toBe(0);
    expect(shown.stderr).toBe("");
    expect(JSON.parse(shown.stdout)).toMatchObject({
      ok: true,
      data: { site: { id: deployedDocument.data.site.id } },
    });

    const invalid = await runBuilt([
      "deploy",
      invalidDirectory,
      "--json",
      "--api-url",
      harness.managementOrigin,
    ]);
    expectSingleJsonError(invalid, 2, "ROOT_INDEX_REQUIRED");

    const missing = await runBuilt([
      "show",
      "99999999-9999-4999-8999-999999999999",
      "--json",
      "--api-url",
      harness.managementOrigin,
    ]);
    expectSingleJsonError(missing, 3, "SITE_NOT_FOUND");
    const missingDocument = JSON.parse(missing.stdout) as {
      error: { details: { requestId?: string } };
    };
    expect(missingDocument.error.details.requestId).toMatch(/^req-[0-9a-z]+$/u);

    const missingHuman = await runBuilt([
      "show",
      "99999999-9999-4999-8999-999999999999",
      "--api-url",
      harness.managementOrigin,
    ]);
    expect(missingHuman.status).toBe(3);
    expect(missingHuman.stdout).toBe("");
    expect(missingHuman.stderr).toMatch(
      /^SITE_NOT_FOUND: .+\nRequest ID: req-[0-9a-z]+\n$/u,
    );

    const networkFailure = await runBuilt([
      "list",
      "--json",
      "--api-url",
      "http://127.0.0.1:1",
    ]);
    expectSingleJsonError(networkFailure, 6, "NETWORK_ERROR");

    const stalledServer = createHttpServer((_request, _response) => undefined);
    await new Promise<void>((resolve, reject) => {
      stalledServer.once("error", reject);
      stalledServer.listen(0, "127.0.0.1", resolve);
    });
    const stalledAddress = stalledServer.address();
    if (stalledAddress === null || typeof stalledAddress === "string") {
      throw new Error("Expected an internet listener address");
    }
    try {
      const timeout = await runBuilt(
        [
          "list",
          "--json",
          "--api-url",
          `http://127.0.0.1:${stalledAddress.port}`,
        ],
        35_000,
      );
      expectSingleJsonError(timeout, 6, "REQUEST_TIMEOUT");
      expect(JSON.parse(timeout.stdout)).toMatchObject({
        error: { details: { timeoutMs: 30_000 } },
      });
    } finally {
      stalledServer.closeAllConnections();
      await new Promise<void>((resolve) =>
        stalledServer.close(() => resolve()),
      );
    }
  }, 40_000);
});

async function run(
  argv: readonly string[],
  dependencies: Pick<RunCliDependencies, "cwd" | "fetchTransport"> = {},
): Promise<CliResult> {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(argv, {
    ...dependencies,
    environment: {},
    stdout: { write: (chunk) => (stdout += chunk) },
    stderr: { write: (chunk) => (stderr += chunk) },
  });
  return { exitCode, stdout, stderr };
}

function parseDeployResult(result: CliResult): { site: SiteDetailResponse } {
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  const document = JSON.parse(result.stdout) as { data: { site: unknown } };
  return { site: siteDetailResponseSchema.parse(document.data.site) };
}

async function runBuilt(
  argv: readonly string[],
  timeoutMilliseconds = 10_000,
): Promise<BuiltCliResult> {
  const child = spawn(process.execPath, [builtCli, ...argv], {
    cwd: process.cwd(),
    env: { ...process.env, PAGE_API_URL: undefined },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const result = await new Promise<Pick<BuiltCliResult, "status" | "signal">>(
    (resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        reject(
          new Error(
            `Built CLI ${JSON.stringify(argv)} did not exit within ${timeoutMilliseconds} milliseconds`,
          ),
        );
      }, timeoutMilliseconds);
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("exit", (status, signal) => {
        clearTimeout(timeout);
        resolve({ status, signal });
      });
    },
  );
  return { ...result, stdout, stderr };
}

function expectSingleJsonError(
  result: BuiltCliResult,
  exitCode: number,
  errorCode: string,
): void {
  expect(result.status).toBe(exitCode);
  expect(result.signal).toBeNull();
  expect(result.stderr).toBe("");
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    error: { code: errorCode, details: expect.any(Object) },
  });
}

async function startRecordingProxy(
  managementOrigin: string,
): Promise<RecordingProxy> {
  const requests: RecordingProxy["requests"] = [];
  const server = createHttpServer((request, response) => {
    requests.push({
      method: request.method ?? "",
      path: request.url ?? "",
    });
    forwardHttpRequest(request, response, managementOrigin);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: nodeServerOrigin(server.address()),
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startDelayedMutationProxy(
  managementOrigin: string,
): Promise<DelayedMutationProxy> {
  let resolveMutationArrived!: () => void;
  const mutationArrived = new Promise<void>((resolve) => {
    resolveMutationArrived = resolve;
  });
  let releaseMutation!: () => void;
  const mutationReleased = new Promise<void>((resolve) => {
    releaseMutation = resolve;
  });
  let hasDelayedMutation = false;
  const server = createHttpServer((request, response) => {
    const isDeploymentMutation =
      request.method === "POST" &&
      request.url?.endsWith("/deployments") === true;
    if (isDeploymentMutation && !hasDelayedMutation) {
      hasDelayedMutation = true;
      resolveMutationArrived();
      void mutationReleased.then(() =>
        forwardHttpRequest(request, response, managementOrigin),
      );
      return;
    }
    forwardHttpRequest(request, response, managementOrigin);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  let closed = false;
  return {
    origin: nodeServerOrigin(server.address()),
    mutationArrived,
    releaseMutation,
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function forwardHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  targetOrigin: string,
): void {
  if (request.url === undefined) {
    response.writeHead(400).end();
    return;
  }
  const upstream = createHttpRequest(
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
  upstream.once("error", (error) => response.destroy(error));
  request.pipe(upstream);
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMilliseconds: number,
  message: string,
): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(message)),
          timeoutMilliseconds,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function startRealCliHarness(): Promise<RealCliHarness> {
  const rootDirectory = await mkdtemp(
    path.join(tmpdir(), "page-real-journey-"),
  );
  const dataDirectory = path.join(rootDirectory, "data");
  const webDistributionDirectory = path.join(rootDirectory, "web");
  await mkdir(webDistributionDirectory, { recursive: true });
  await writeFile(
    path.join(webDistributionDirectory, "index.html"),
    "<!doctype html>",
  );

  let artifactTargetOrigin: string | null = null;
  const artifactProxy = createHttpServer((request, response) => {
    if (artifactTargetOrigin === null || request.url === undefined) {
      response.writeHead(503).end();
      return;
    }
    const upstream = createHttpRequest(
      new URL(request.url, artifactTargetOrigin),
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
  await new Promise<void>((resolve, reject) => {
    artifactProxy.once("error", reject);
    artifactProxy.listen(0, "127.0.0.1", resolve);
  });
  const artifactOrigin = nodeServerOrigin(artifactProxy.address());

  const config = loadConfig(
    {
      NODE_ENV: "production",
      APP_DATA_DIR: dataDirectory,
      MANAGEMENT_HOST: "127.0.0.1",
      MANAGEMENT_PORT: "3000",
      MANAGEMENT_PUBLIC_URL: "http://localhost:3000",
      ARTIFACT_HOST: "127.0.0.1",
      ARTIFACT_PORT: "3001",
      ARTIFACT_PUBLIC_BASE_URL: artifactOrigin,
    },
    rootDirectory,
  );
  const paths: ApplicationPaths = {
    migrationsDirectory,
    webDistributionDirectory,
  };
  const application = await createApplication(config, paths);
  const directArtifactAddress = await application.artifactServer.listen({
    host: "127.0.0.1",
    port: 0,
  });
  artifactTargetOrigin = directArtifactAddress;
  const managementOrigin = await application.managementServer.listen({
    host: "127.0.0.1",
    port: 0,
  });

  let closed = false;
  const harness: RealCliHarness = {
    application,
    artifactOrigin,
    dataDirectory,
    managementOrigin,
    rootDirectory,
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      application.managementServer.server.closeAllConnections();
      application.artifactServer.server.closeAllConnections();
      artifactProxy.closeAllConnections();
      await Promise.allSettled([
        application.close(),
        new Promise<void>((resolve) => artifactProxy.close(() => resolve())),
      ]);
      await rm(rootDirectory, { recursive: true, force: true });
    },
  };
  harnesses.add(harness);
  return harness;
}

function nodeServerOrigin(address: AddressInfo | string | null): string {
  if (address === null || typeof address === "string") {
    throw new Error("Expected an internet listener address");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function createZip(
  entries: readonly { name: string; content: string }[],
): Promise<Buffer> {
  const zip = new ZipFile();
  const chunks: Buffer[] = [];
  const completed = new Promise<Buffer>((resolve, reject) => {
    zip.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.once("error", reject);
    zip.outputStream.once("end", () => resolve(Buffer.concat(chunks)));
  });
  for (const entry of entries) {
    zip.addBuffer(Buffer.from(entry.content), entry.name);
  }
  zip.end();
  return await completed;
}
