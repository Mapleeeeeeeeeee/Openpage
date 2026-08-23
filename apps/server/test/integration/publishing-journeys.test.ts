import { deflateRawSync } from "node:zlib";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { request as createHttpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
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

type ZipEntry = {
  name: string;
  content: string;
};

type JourneyHarness = {
  application: Application;
  artifactPort: number;
  dataDirectory: string;
  managementBaseUrl: string;
  managementPort: number;
  rootDirectory: string;
};

const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations", import.meta.url),
);
const openHarnesses = new Set<Application>();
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

describe("publishing journeys", () => {
  it("serves legacy control characters as visible safe metadata without losing list rows", async () => {
    const harness = await startHarness();
    const legacy = await createHtmlSite(harness, "legacy-controls", "legacy");
    const unaffected = await createHtmlSite(
      harness,
      "unaffected-site",
      "unaffected",
    );
    harness.application.database
      .prepare("UPDATE sites SET name = ? WHERE id = ?")
      .run("Report\u001b]8;;https://evil.test\u0007link", legacy.id);
    harness.application.database
      .prepare("UPDATE deployments SET label = ? WHERE id = ?")
      .run("release\u009b31m", legacy.activeDeploymentId);

    const listResponse = await fetch(`${harness.managementBaseUrl}/api/sites`);
    const detailResponse = await fetch(
      `${harness.managementBaseUrl}/api/sites/${legacy.id}`,
    );

    expect(listResponse.status).toBe(200);
    expect(detailResponse.status).toBe(200);
    const listBody = await listResponse.text();
    const detailBody = await detailResponse.text();
    expect(`${listBody}${detailBody}`).not.toMatch(/\p{Cc}/u);
    const sites = siteListResponseSchema.parse(JSON.parse(listBody)).sites;
    expect(sites.map(({ id }) => id)).toEqual(
      expect.arrayContaining([legacy.id, unaffected.id]),
    );
    expect(sites.find(({ id }) => id === legacy.id)?.name).toBe(
      "Report�]8;;https://evil.test�link",
    );
    const detail = siteDetailResponseSchema.parse(JSON.parse(detailBody));
    expect(detail.name).toBe("Report�]8;;https://evil.test�link");
    expect(detail.deployments[0]?.label).toBe("release�31m");
  });

  it("rejects controls in new metadata before changing SQLite", async () => {
    const harness = await startHarness();
    const createForm = new FormData();
    createForm.append("name", "Report\u001b]8;;bad");
    createForm.append(
      "artifact",
      new Blob(["<!doctype html><p>bad</p>"], { type: "text/html" }),
      "index.html",
    );

    const createResponse = await fetch(
      `${harness.managementBaseUrl}/api/sites`,
      { method: "POST", body: createForm },
    );
    expect(createResponse.status).toBe(400);
    expect(await listSites(harness.managementBaseUrl)).toHaveLength(0);

    const site = await createHtmlSite(harness, "safe-site", "safe");
    const publishForm = new FormData();
    publishForm.append("expectedActiveDeploymentId", site.activeDeploymentId);
    publishForm.append("label", "release\u009b31m");
    publishForm.append(
      "artifact",
      new Blob(["<!doctype html><p>bad label</p>"], { type: "text/html" }),
      "index.html",
    );
    const publishResponse = await fetch(
      `${harness.managementBaseUrl}/api/sites/${site.id}/deployments`,
      { method: "POST", body: publishForm },
    );

    expect(publishResponse.status).toBe(400);
    const unchanged = siteDetailResponseSchema.parse(
      await (
        await fetch(`${harness.managementBaseUrl}/api/sites/${site.id}`)
      ).json(),
    );
    expect(unchanged.deployments).toHaveLength(1);
    expect(unchanged.activeDeploymentId).toBe(site.activeDeploymentId);
  });

  it("creates UUID defaults and applies optional label and initial retention", async () => {
    const harness = await startHarness();
    const defaultsForm = new FormData();
    defaultsForm.append(
      "artifact",
      new Blob(["<!doctype html><p>generated</p>"], { type: "text/html" }),
      "index.html",
    );

    const defaultsResponse = await fetch(
      `${harness.managementBaseUrl}/api/sites`,
      { method: "POST", body: defaultsForm },
    );
    expect(defaultsResponse.status).toBe(201);
    const defaults = siteDetailResponseSchema.parse(
      await defaultsResponse.json(),
    );
    expect(defaults).toMatchObject({
      name: defaults.id,
      slug: defaults.id,
      retention: { mode: "forever" },
      lifecycle: { status: "active", expiresAt: null },
      deployments: [expect.objectContaining({ label: "Initial deployment" })],
    });

    const customForm = new FormData();
    customForm.append("name", "Custom report");
    customForm.append("label", "  First release  ");
    customForm.append("retentionDays", "30");
    customForm.append(
      "artifact",
      new Blob(["<!doctype html><p>custom</p>"], { type: "text/html" }),
      "index.html",
    );
    const customResponse = await fetch(
      `${harness.managementBaseUrl}/api/sites`,
      {
        method: "POST",
        body: customForm,
      },
    );
    expect(customResponse.status).toBe(201);
    const custom = siteDetailResponseSchema.parse(await customResponse.json());
    expect(custom).toMatchObject({
      name: "Custom report",
      slug: custom.id,
      retention: { mode: "finite", days: 30 },
      deployments: [expect.objectContaining({ label: "First release" })],
    });

    const foreverForm = new FormData();
    foreverForm.append("forever", "true");
    foreverForm.append(
      "artifact",
      new Blob(["<!doctype html><p>forever</p>"], { type: "text/html" }),
      "index.html",
    );
    const foreverResponse = await fetch(
      `${harness.managementBaseUrl}/api/sites`,
      { method: "POST", body: foreverForm },
    );
    expect(foreverResponse.status).toBe(201);
    expect(
      siteDetailResponseSchema.parse(await foreverResponse.json()),
    ).toMatchObject({
      retention: { mode: "forever" },
      lifecycle: { status: "active", expiresAt: null },
    });
  });

  it("creates an HTML site and serves its fixed artifact URL", async () => {
    const harness = await startHarness();

    const created = await createHtmlSite(
      harness,
      "journey-create",
      "journey-v1",
    );
    const artifact = await fetch(created.artifactUrl);

    expect(artifact.status).toBe(200);
    expect(await artifact.text()).toContain("journey-v1");
    expect(created.deployments).toHaveLength(1);
    expect(created.deployments[0]).toMatchObject({
      versionNumber: 1,
      label: "Initial deployment",
      isActive: true,
    });
  });

  it("publishes a ZIP with a nested asset while preserving the fixed URL", async () => {
    const harness = await startHarness();
    const created = await createHtmlSite(
      harness,
      "journey-update",
      "journey-v1",
    );
    const archive = createZip([
      {
        name: "index.html",
        content: '<!doctype html><p>journey-v2</p><img src="assets/logo.svg">',
      },
      {
        name: "assets/logo.svg",
        content:
          '<svg xmlns="http://www.w3.org/2000/svg"><text>nested-logo</text></svg>',
      },
    ]);

    const response = await publishArtifact(
      harness.managementBaseUrl,
      created.id,
      created.activeDeploymentId,
      "site-v2.zip",
      archive,
    );
    expect(response.status).toBe(201);
    const updated = siteDetailResponseSchema.parse(await response.json());

    expect(updated.artifactUrl).toBe(created.artifactUrl);
    expect(updated.deployments).toHaveLength(2);
    expect(updated.deployments[0]).toMatchObject({
      versionNumber: 2,
      label: "Deployment 2",
      isActive: true,
    });
    expect(updated.deployments[1]).toMatchObject({
      versionNumber: 1,
      label: "Initial deployment",
      isActive: false,
    });
    expect(await (await fetch(updated.artifactUrl)).text()).toContain(
      "journey-v2",
    );
    const nestedAsset = await fetch(
      new URL("assets/logo.svg", updated.artifactUrl),
    );
    expect(nestedAsset.status).toBe(200);
    expect(await nestedAsset.text()).toContain("nested-logo");
  });

  it("rejects stale HTTP updates without residue and lets force bypass only CAS", async () => {
    const harness = await startHarness(undefined, undefined, {
      DEFAULT_SITE_RETENTION_DAYS: "14",
    });
    const created = await createHtmlSite(harness, "journey-cas", "v1");
    const staleExpected = created.activeDeploymentId;

    const firstResponse = await publishArtifact(
      harness.managementBaseUrl,
      created.id,
      staleExpected,
      "v2.html",
      Buffer.from("<!doctype html><p>v2</p>"),
      { label: "Client A" },
    );
    expect(firstResponse.status).toBe(201);
    const first = siteDetailResponseSchema.parse(await firstResponse.json());
    const beforeStale = harness.application.repository.findDetailById(
      created.id,
    );

    const staleResponse = await publishArtifact(
      harness.managementBaseUrl,
      created.id,
      staleExpected,
      "stale.html",
      Buffer.from("<!doctype html><p>stale</p>"),
      { label: "Client B" },
    );
    expect(staleResponse.status).toBe(409);
    expect(errorResponseSchema.parse(await staleResponse.json())).toEqual({
      error: {
        code: "STALE_DEPLOYMENT",
        message: `Site '${created.id}' has changed since the deployment started`,
        details: {
          expectedActiveDeploymentId: staleExpected,
          actualActiveDeploymentId: first.activeDeploymentId,
        },
      },
    });
    expect(harness.application.repository.findDetailById(created.id)).toEqual(
      beforeStale,
    );
    expect(
      await readdir(path.join(harness.dataDirectory, "artifacts", created.id)),
    ).toHaveLength(2);

    const forceResponse = await publishArtifact(
      harness.managementBaseUrl,
      created.id,
      staleExpected,
      "forced.html",
      Buffer.from("<!doctype html><p>forced</p>"),
      { force: true, label: "Forced" },
    );
    expect(forceResponse.status).toBe(201);
    const forced = siteDetailResponseSchema.parse(await forceResponse.json());
    expect(forced).toMatchObject({
      deployments: [
        expect.objectContaining({ versionNumber: 3, label: "Forced" }),
        expect.objectContaining({ versionNumber: 2, label: "Client A" }),
        expect.objectContaining({ versionNumber: 1 }),
      ],
    });

    const beforeUnsafeForce = harness.application.repository.findDetailById(
      created.id,
    );
    const unsafeForce = await publishArtifact(
      harness.managementBaseUrl,
      created.id,
      forced.activeDeploymentId,
      "unsafe-force.zip",
      createZip([
        { name: "index.html", content: "safe" },
        { name: "../escape.html", content: "must not escape" },
      ]),
      { force: true },
    );
    expect(unsafeForce.status).toBe(422);
    expect(errorResponseSchema.parse(await unsafeForce.json())).toMatchObject({
      error: { code: "INVALID_ARTIFACT" },
    });
    expect(harness.application.repository.findDetailById(created.id)).toEqual(
      beforeUnsafeForce,
    );
    expect(
      await readdir(path.join(harness.dataDirectory, "artifacts", created.id)),
    ).toHaveLength(3);
    expect(await findNamedFile(harness.rootDirectory, "escape.html")).toEqual(
      [],
    );

    harness.application.repository.expireDueSites({
      expiredAt: "2027-01-01T00:00:00.000Z",
      purgeAfter: "2027-01-04T00:00:00.000Z",
      audit: {
        occurredAt: Date.parse("2027-01-01T00:00:00.000Z"),
        requestId: null,
        correlationId: "00000000-0000-4000-8000-00000000a003",
        actor: { type: "system", id: null },
      },
    });
    const beforeExpiredForce = harness.application.repository.findDetailById(
      created.id,
    );
    const expiredForce = await publishArtifact(
      harness.managementBaseUrl,
      created.id,
      forced.activeDeploymentId,
      "expired-force.html",
      Buffer.from("<!doctype html><p>must not publish</p>"),
      { force: true },
    );
    expect(expiredForce.status).toBe(409);
    expect((await expiredForce.json()).error.code).toBe("SITE_EXPIRED");
    expect(harness.application.repository.findDetailById(created.id)).toEqual(
      beforeExpiredForce,
    );
    expect(
      await readdir(path.join(harness.dataDirectory, "artifacts", created.id)),
    ).toHaveLength(3);
  });

  it("rolls back to version 1 at the same URL and keeps both versions in history", async () => {
    const harness = await startHarness();
    const created = await createHtmlSite(
      harness,
      "journey-rollback",
      "journey-v1",
    );
    const versionOneId = created.deployments[0]?.id;
    expect(versionOneId).toBeDefined();
    const publishResponse = await publishArtifact(
      harness.managementBaseUrl,
      created.id,
      created.activeDeploymentId,
      "version-2.html",
      Buffer.from("<!doctype html><p>journey-v2</p>"),
    );
    expect(publishResponse.status).toBe(201);
    const updated = siteDetailResponseSchema.parse(
      await publishResponse.json(),
    );

    const rollbackResponse = await fetch(
      `${harness.managementBaseUrl}/api/sites/${created.id}/rollback`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deploymentId: versionOneId }),
      },
    );
    expect(rollbackResponse.status).toBe(200);
    const rolledBack = siteDetailResponseSchema.parse(
      await rollbackResponse.json(),
    );

    expect(rolledBack.artifactUrl).toBe(created.artifactUrl);
    expect(rolledBack.deployments).toHaveLength(2);
    expect(
      rolledBack.deployments.filter((deployment) => deployment.isActive),
    ).toEqual([
      expect.objectContaining({ id: versionOneId, versionNumber: 1 }),
    ]);
    expect(rolledBack.deployments.map((deployment) => deployment.id)).toEqual(
      updated.deployments.map((deployment) => deployment.id),
    );
    expect(await (await fetch(rolledBack.artifactUrl)).text()).toContain(
      "journey-v1",
    );
  });

  it("rejects system rollback without changing current content, history, retention, or files", async () => {
    const harness = await startHarness();
    const created =
      await harness.application.publishingService.createSystemSite({
        name: "System rollback fixture",
        slug: "system-rollback-fixture",
        upload: {
          filename: "v1.html",
          stream: Readable.from("<!doctype html><p>system-v1</p>"),
        },
      });
    const updated =
      await harness.application.publishingService.publishSystemDeployment(
        created.id,
        {
          expectedActiveDeploymentId: created.activeDeploymentId,
          upload: {
            filename: "v2.html",
            stream: Readable.from("<!doctype html><p>system-v2</p>"),
          },
        },
      );
    const versionOneId = created.deployments[0]?.id;
    expect(versionOneId).toBeDefined();
    const siteDirectory = path.join(
      harness.dataDirectory,
      "artifacts",
      created.id,
    );
    const contentBefore = await (await fetch(updated.artifactUrl)).text();
    const detailBefore = harness.application.repository.findDetailById(
      created.id,
    );
    const filesBefore = await artifactFileSnapshot(siteDirectory);

    const rollbackResponse = await fetch(
      `${harness.managementBaseUrl}/api/sites/${created.id}/rollback`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deploymentId: versionOneId }),
      },
    );

    expect(rollbackResponse.status).toBe(409);
    expect(errorResponseSchema.parse(await rollbackResponse.json())).toEqual({
      error: {
        code: "SYSTEM_SITE_IMMUTABLE",
        message: `System site '${created.id}' cannot be changed`,
        details: { siteId: created.id },
      },
    });
    expect(harness.application.repository.findDetailById(created.id)).toEqual(
      detailBefore,
    );
    expect(await artifactFileSnapshot(siteDirectory)).toEqual(filesBefore);
    expect(await (await fetch(updated.artifactUrl)).text()).toBe(contentBefore);
    expect(contentBefore).toContain("system-v2");
  });

  it("deletes a site from the list and makes its fixed URL return 404", async () => {
    const harness = await startHarness();
    const created = await createHtmlSite(
      harness,
      "journey-delete",
      "journey-v1",
    );

    const deleteResponse = await fetch(
      `${harness.managementBaseUrl}/api/sites/${created.id}`,
      { method: "DELETE" },
    );
    expect(deleteResponse.status).toBe(204);

    const artifactResponse = await fetch(created.artifactUrl);
    const listResponse = await fetch(`${harness.managementBaseUrl}/api/sites`);
    const list = siteListResponseSchema.parse(await listResponse.json());
    expect(artifactResponse.status).toBe(404);
    expect(list.sites.some((site) => site.id === created.id)).toBe(false);
    await expect(
      stat(path.join(harness.dataDirectory, "artifacts", created.id)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the current version, history, and artifact URL after restart", async () => {
    const harness = await startHarness();
    const created = await createHtmlSite(
      harness,
      "journey-restart",
      "journey-v1",
    );
    const publishResponse = await publishArtifact(
      harness.managementBaseUrl,
      created.id,
      created.activeDeploymentId,
      "version-2.html",
      Buffer.from("<!doctype html><p>journey-v2</p>"),
    );
    expect(publishResponse.status).toBe(201);
    const beforeRestart = siteDetailResponseSchema.parse(
      await publishResponse.json(),
    );

    await closeHarness(harness.application);
    const restarted = await startHarness(harness.rootDirectory, {
      artifactPort: harness.artifactPort,
      managementPort: harness.managementPort,
    });
    const detailResponse = await fetch(
      `${restarted.managementBaseUrl}/api/sites/${created.id}`,
    );
    expect(detailResponse.status).toBe(200);
    const afterRestart = siteDetailResponseSchema.parse(
      await detailResponse.json(),
    );

    expect(afterRestart).toEqual(beforeRestart);
    const artifactResponse = await fetch(afterRestart.artifactUrl);
    expect(artifactResponse.status).toBe(200);
    expect(await artifactResponse.text()).toContain("journey-v2");
  });

  it("rejects ZIP traversal without leaving a site or escaped file", async () => {
    const harness = await startHarness();
    const archive = createZip([
      { name: "index.html", content: "safe entry" },
      { name: "../escape.html", content: "must not escape" },
    ]);
    const form = new FormData();
    form.append("name", "Unsafe upload");
    form.append("slug", "unsafe-upload");
    form.append("artifact", new Blob([Uint8Array.from(archive)]), "unsafe.zip");

    const response = await fetch(`${harness.managementBaseUrl}/api/sites`, {
      method: "POST",
      body: form,
    });
    expect(response.status).toBe(422);
    expect(errorResponseSchema.parse(await response.json())).toMatchObject({
      error: { code: "INVALID_ARTIFACT" },
    });

    const listResponse = await fetch(`${harness.managementBaseUrl}/api/sites`);
    expect(
      siteListResponseSchema.parse(await listResponse.json()).sites,
    ).toEqual([]);
    expect(await findNamedFile(harness.rootDirectory, "escape.html")).toEqual(
      [],
    );
    expect(await readdir(path.join(harness.dataDirectory, "tmp"))).toEqual([]);
  });

  it("identifies an upload-size limit over the public API without leaving a site", async () => {
    const harness = await startHarness(undefined, undefined, {
      MAX_UPLOAD_BYTES: "4",
    });
    const form = new FormData();
    form.append("name", "Oversized upload");
    form.append("slug", "oversized-upload");
    form.append("artifact", new Blob(["12345"]), "index.html");

    const response = await fetch(`${harness.managementBaseUrl}/api/sites`, {
      method: "POST",
      body: form,
    });

    expect(response.status).toBe(413);
    expect(errorResponseSchema.parse(await response.json())).toEqual({
      error: {
        code: "LIMIT_EXCEEDED",
        message: "Upload exceeds the maximum size of 4 bytes",
        details: { limit: "uploadBytes", maximum: 4 },
      },
    });
    expect(await listSites(harness.managementBaseUrl)).toEqual([]);
    expect(await readdir(path.join(harness.dataDirectory, "tmp"))).toEqual([]);
  });

  it("identifies an archive-entry limit over the public API without leaving a site", async () => {
    const harness = await startHarness();
    const archive = padZipToSize(
      createZip([
        { name: "index.html", content: "ok" },
        ...Array.from({ length: 1_000 }, (_, index) => ({
          name: `file-${index}.txt`,
          content: "",
        })),
      ]),
      152_001,
    );

    const response = await postCurlShapedMultipart(
      harness.managementBaseUrl,
      "Too many entries",
      "too-many-entries",
      archive,
    );

    expect(response.statusCode).toBe(413);
    expect(errorResponseSchema.parse(JSON.parse(response.body))).toEqual({
      error: {
        code: "LIMIT_EXCEEDED",
        message: "Archive exceeds the entry count limit of 1000",
        details: { limit: "archiveEntries", maximum: 1_000 },
      },
    });
    expect(await listSites(harness.managementBaseUrl)).toEqual([]);
    expect(await readdir(path.join(harness.dataDirectory, "tmp"))).toEqual([]);
  }, 15_000);

  it("accepts exactly 1000 archive entries from a curl-shaped multipart request", async () => {
    const harness = await startHarness();
    const archive = padZipToSize(
      createZip([
        { name: "index.html", content: "ok" },
        ...Array.from({ length: 999 }, (_, index) => ({
          name: `file-${index}.txt`,
          content: "",
        })),
      ]),
      152_001,
    );

    const response = await postCurlShapedMultipart(
      harness.managementBaseUrl,
      "Exact entry boundary",
      "exact-entry-boundary",
      archive,
    );

    expect(response.statusCode).toBe(201);
    expect(
      siteDetailResponseSchema.parse(JSON.parse(response.body)),
    ).toMatchObject({
      slug: "exact-entry-boundary",
      deployments: [{ fileCount: 1_000, isActive: true }],
    });
  }, 15_000);
});

async function startHarness(
  existingRootDirectory?: string,
  existingPorts?: { artifactPort: number; managementPort: number },
  configOverrides: Record<string, string> = {},
): Promise<JourneyHarness> {
  const rootDirectory =
    existingRootDirectory ??
    (await mkdtemp(path.join(tmpdir(), "publishing-journeys-")));
  temporaryDirectories.add(rootDirectory);
  const dataDirectory = path.join(rootDirectory, "data");
  const webDistributionDirectory = path.join(rootDirectory, "web-dist");
  await mkdir(webDistributionDirectory, { recursive: true });
  await writeFile(
    path.join(webDistributionDirectory, "index.html"),
    "<!doctype html><p>test dashboard</p>",
  );
  const [managementPort, artifactPort] =
    existingPorts === undefined
      ? await Promise.all([findAvailablePort(), findAvailablePort()])
      : [existingPorts.managementPort, existingPorts.artifactPort];
  const config = loadConfig(
    {
      NODE_ENV: "production",
      APP_DATA_DIR: dataDirectory,
      MANAGEMENT_HOST: "127.0.0.1",
      MANAGEMENT_PORT: String(managementPort),
      MANAGEMENT_PUBLIC_URL: `http://localhost:${managementPort}`,
      ARTIFACT_HOST: "127.0.0.1",
      ARTIFACT_PORT: String(artifactPort),
      ARTIFACT_PUBLIC_BASE_URL: `http://127.0.0.1:${artifactPort}`,
      ...configOverrides,
    },
    rootDirectory,
  );
  const paths: ApplicationPaths = {
    migrationsDirectory,
    webDistributionDirectory,
  };
  const application = await createApplication(config, paths);
  openHarnesses.add(application);
  await application.start();
  return {
    application,
    artifactPort,
    dataDirectory,
    managementBaseUrl: `http://127.0.0.1:${managementPort}`,
    managementPort,
    rootDirectory,
  };
}

async function listSites(managementBaseUrl: string) {
  const response = await fetch(`${managementBaseUrl}/api/sites`);
  expect(response.status).toBe(200);
  return siteListResponseSchema.parse(await response.json()).sites;
}

async function postCurlShapedMultipart(
  managementBaseUrl: string,
  name: string,
  slug: string,
  archive: Buffer,
): Promise<{ statusCode: number | undefined; body: string }> {
  const boundary = "------------------------curl-shaped-boundary";
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\n${name}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="slug"\r\n\r\n${slug}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="artifact"; filename="site.zip"\r\n` +
        "Content-Type: application/zip\r\n\r\n",
    ),
    archive,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const url = new URL("/api/sites", managementBaseUrl);

  return await new Promise((resolve, reject) => {
    const request = createHttpRequest(
      url,
      {
        method: "POST",
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
          "content-length": body.length,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("end", () => {
          resolve({
            statusCode: response.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    request.once("error", reject);
    request.end(body);
  });
}

async function closeHarness(application: Application): Promise<void> {
  application.managementServer.server.closeAllConnections();
  application.artifactServer.server.closeAllConnections();
  await application.close();
  openHarnesses.delete(application);
}

async function createHtmlSite(
  harness: JourneyHarness,
  slug: string,
  marker: string,
): Promise<SiteDetailResponse> {
  const form = new FormData();
  form.append("name", `Site ${slug}`);
  form.append("slug", slug);
  form.append(
    "artifact",
    new Blob([`<!doctype html><p>${marker}</p>`], { type: "text/html" }),
    "index.html",
  );
  const response = await fetch(`${harness.managementBaseUrl}/api/sites`, {
    method: "POST",
    body: form,
  });
  expect(response.status).toBe(201);
  return siteDetailResponseSchema.parse(await response.json());
}

async function publishArtifact(
  managementBaseUrl: string,
  siteId: string,
  expectedActiveDeploymentId: string,
  filename: string,
  content: Buffer,
  options: { force?: boolean; label?: string } = {},
): Promise<Response> {
  const form = new FormData();
  form.append("expectedActiveDeploymentId", expectedActiveDeploymentId);
  if (options.label !== undefined) {
    form.append("label", options.label);
  }
  if (options.force === true) {
    form.append("force", "true");
  }
  form.append("artifact", new Blob([Uint8Array.from(content)]), filename);
  return await fetch(`${managementBaseUrl}/api/sites/${siteId}/deployments`, {
    method: "POST",
    body: form,
  });
}

async function findAvailablePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate an ephemeral TCP port"));
        return;
      }
      server.close((error) => {
        if (error !== undefined) {
          reject(error);
          return;
        }
        resolve(address.port);
      });
    });
  });
}

async function findNamedFile(
  directory: string,
  filename: string,
): Promise<string[]> {
  const matches: string[] = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      matches.push(...(await findNamedFile(entryPath, filename)));
    } else if (entry.name === filename) {
      matches.push(entryPath);
    }
  }
  return matches;
}

async function artifactFileSnapshot(
  directory: string,
  relativeDirectory = "",
): Promise<ReadonlyArray<{ path: string; content: string }>> {
  const entries = await readdir(path.join(directory, relativeDirectory), {
    withFileTypes: true,
  });
  const snapshot: Array<{ path: string; content: string }> = [];
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const relativePath = path.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) {
      snapshot.push(...(await artifactFileSnapshot(directory, relativePath)));
      continue;
    }
    snapshot.push({
      path: relativePath,
      content: await readFile(path.join(directory, relativePath), "utf8"),
    });
  }
  return snapshot;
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

function padZipToSize(archive: Buffer, targetBytes: number): Buffer {
  const commentBytes = targetBytes - archive.length;
  if (commentBytes < 0 || commentBytes > 0xffff) {
    throw new Error("Target ZIP size cannot be represented by an EOCD comment");
  }
  const paddedArchive = Buffer.from(archive);
  paddedArchive.writeUInt16LE(commentBytes, paddedArchive.length - 2);
  return Buffer.concat([paddedArchive, Buffer.alloc(commentBytes)]);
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
