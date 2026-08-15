import { createReadStream } from "node:fs";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildDemoZip,
  defaultDemoSourceDirectory,
  defaultDemoZipPath,
} from "../../../../scripts/build-demo-zip.ts";
import { createApplicationResources, type ApplicationResources } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { buildArtifactServer } from "../../src/controllers/artifact-controller.js";
import { FilesystemArtifactReader } from "../../src/storage/artifact-reader.js";

const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations", import.meta.url),
);
const temporaryDirectories = new Set<string>();
const openResources = new Set<ApplicationResources>();

afterEach(async () => {
  for (const resources of openResources) {
    resources.database.close();
  }
  openResources.clear();
  await Promise.all(
    [...temporaryDirectories].map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
  temporaryDirectories.clear();
});

describe("committed Demo artifact", () => {
  it("rebuilds deterministically and serves the root plus all nested examples", async () => {
    const rootDirectory = await mkdtemp(path.join(tmpdir(), "demo-artifact-"));
    temporaryDirectories.add(rootDirectory);
    const firstZipPath = path.join(rootDirectory, "first.zip");
    const secondZipPath = path.join(rootDirectory, "second.zip");
    const [firstBuild, secondBuild, committedZip] = await Promise.all([
      buildDemoZip(firstZipPath),
      buildDemoZip(secondZipPath),
      readFile(defaultDemoZipPath),
    ]);

    expect(firstBuild).toEqual(secondBuild);
    expect(firstBuild).toEqual(committedZip);
    expect(await readFile(firstZipPath)).toEqual(await readFile(secondZipPath));

    const dataDirectory = path.join(rootDirectory, "data");
    await mkdir(dataDirectory, { recursive: true });
    const config = loadConfig(
      {
        NODE_ENV: "test",
        APP_DATA_DIR: dataDirectory,
        MANAGEMENT_PUBLIC_URL: "http://localhost:3000",
        ARTIFACT_PUBLIC_BASE_URL: "http://127.0.0.1:3001",
      },
      rootDirectory,
    );
    const resources = await createApplicationResources(config, { migrationsDirectory });
    openResources.add(resources);
    const site = await resources.publishingService.createSite({
      name: "功能 Demo",
      slug: "demo",
      upload: {
        filename: "demo-site.zip",
        stream: createReadStream(defaultDemoZipPath),
      },
    });
    expect(site.artifactUrl).toBe("http://127.0.0.1:3001/s/demo/");
    expect(site.deployments[0]).toMatchObject({ fileCount: 14, sourceKind: "zip" });

    const artifactServer = buildArtifactServer({
      siteQueryService: resources.queryService,
      artifactReader: new FilesystemArtifactReader(dataDirectory),
    });
    const address = await artifactServer.listen({ host: "127.0.0.1", port: 0 });
    try {
      const root = await fetch(`${address}/s/demo/`);
      expect(root.status).toBe(200);
      expect(root.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const rootHtml = await root.text();
      expect(rootHtml).toContain('href="./examples/pure-html/"');
      expect(rootHtml).toContain('href="./examples/photo-site/"');
      expect(rootHtml).toContain('href="./examples/multi-page/"');

      const pureHtml = await fetch(`${address}/s/demo/examples/pure-html/`);
      expect(pureHtml.status).toBe(200);
      expect(await pureHtml.text()).toContain("一個檔案，完整呈現。");

      const photoPage = await fetch(`${address}/s/demo/examples/photo-site/`);
      expect(photoPage.status).toBe(200);
      expect(await photoPage.text()).toContain('src="./assets/photo.png"');
      const [photo, photoScript] = await Promise.all([
        fetch(`${address}/s/demo/examples/photo-site/assets/photo.png`),
        fetch(`${address}/s/demo/examples/photo-site/assets/app.js`),
      ]);
      expect(photo.status).toBe(200);
      expect(photo.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await photo.arrayBuffer())).toEqual(
        await readFile(path.join(defaultDemoSourceDirectory, "examples/photo-site/assets/photo.png")),
      );
      expect(await photoScript.text()).toContain("https://naas.isalman.dev/no");

      const [multiPage, nestedPage, metrics] = await Promise.all([
        fetch(`${address}/s/demo/examples/multi-page/`),
        fetch(`${address}/s/demo/examples/multi-page/details/`),
        fetch(`${address}/s/demo/examples/multi-page/data/metrics.json`),
      ]);
      expect(multiPage.status).toBe(200);
      expect(await multiPage.text()).toContain('href="./details/"');
      expect(nestedPage.status).toBe(200);
      expect(await nestedPage.text()).toContain('href="../assets/styles.css"');
      expect(metrics.status).toBe(200);
      expect(metrics.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(await metrics.json()).toEqual({
        publishedPages: 2,
        localAssets: 3,
        externalRequests: 0,
      });
    } finally {
      artifactServer.server.closeAllConnections();
      await artifactServer.close();
    }
  }, 15_000);
});
