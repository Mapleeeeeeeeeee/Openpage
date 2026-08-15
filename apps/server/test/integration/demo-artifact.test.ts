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

type ExpectedArtifact = {
  route: string;
  sourcePath: string;
  contentType: string;
};

const expectedArtifacts: ExpectedArtifact[] = [
  { route: "/s/demo/", sourcePath: "index.html", contentType: "text/html; charset=utf-8" },
  {
    route: "/s/demo/assets/shared.css",
    sourcePath: "assets/shared.css",
    contentType: "text/css; charset=utf-8",
  },
  {
    route: "/s/demo/assets/shared.js",
    sourcePath: "assets/shared.js",
    contentType: "text/javascript; charset=utf-8",
  },
  {
    route: "/s/demo/data/metrics.json",
    sourcePath: "data/metrics.json",
    contentType: "application/json; charset=utf-8",
  },
  {
    route: "/s/demo/examples/pure-html/",
    sourcePath: "examples/pure-html/index.html",
    contentType: "text/html; charset=utf-8",
  },
  {
    route: "/s/demo/examples/photo-site/",
    sourcePath: "examples/photo-site/index.html",
    contentType: "text/html; charset=utf-8",
  },
  {
    route: "/s/demo/examples/photo-site/assets/styles.css",
    sourcePath: "examples/photo-site/assets/styles.css",
    contentType: "text/css; charset=utf-8",
  },
  {
    route: "/s/demo/examples/photo-site/assets/app.js",
    sourcePath: "examples/photo-site/assets/app.js",
    contentType: "text/javascript; charset=utf-8",
  },
  {
    route: "/s/demo/examples/photo-site/assets/photo.png",
    sourcePath: "examples/photo-site/assets/photo.png",
    contentType: "image/png",
  },
  {
    route: "/s/demo/examples/multi-page/",
    sourcePath: "examples/multi-page/index.html",
    contentType: "text/html; charset=utf-8",
  },
  {
    route: "/s/demo/examples/multi-page/details/",
    sourcePath: "examples/multi-page/details/index.html",
    contentType: "text/html; charset=utf-8",
  },
  {
    route: "/s/demo/examples/multi-page/assets/styles.css",
    sourcePath: "examples/multi-page/assets/styles.css",
    contentType: "text/css; charset=utf-8",
  },
  {
    route: "/s/demo/examples/multi-page/assets/app.js",
    sourcePath: "examples/multi-page/assets/app.js",
    contentType: "text/javascript; charset=utf-8",
  },
  {
    route: "/s/demo/examples/multi-page/data/metrics.json",
    sourcePath: "examples/multi-page/data/metrics.json",
    contentType: "application/json; charset=utf-8",
  },
];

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
  it("rebuilds deterministically and serves every local reference from its committed source", async () => {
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

    const expectedReferencedRoutes = await readExpectedLocalReferences();
    expect(expectedReferencedRoutes).toEqual(
      expectedArtifacts.map(({ route }) => route).sort(),
    );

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
      for (const expected of expectedArtifacts) {
        const response = await fetch(`${address}${expected.route}`);
        expect(response.status, expected.route).toBe(200);
        expect(response.headers.get("content-type"), expected.route).toBe(expected.contentType);
        expect(Buffer.from(await response.arrayBuffer()), expected.route).toEqual(
          await readFile(path.join(defaultDemoSourceDirectory, expected.sourcePath)),
        );
      }
    } finally {
      artifactServer.server.closeAllConnections();
      await artifactServer.close();
    }
  }, 15_000);
});

async function readExpectedLocalReferences(): Promise<string[]> {
  const routes = new Set<string>();
  const htmlArtifacts = expectedArtifacts.filter(({ sourcePath }) => sourcePath.endsWith(".html"));

  for (const artifact of htmlArtifacts) {
    const source = await readFile(
      path.join(defaultDemoSourceDirectory, artifact.sourcePath),
      "utf8",
    );
    const references = [
      ...source.matchAll(/(?:href|src)="([^"]+)"/g),
      ...source.matchAll(/data-metrics-url="([^"]+)"/g),
    ];
    for (const match of references) {
      const reference = match[1]!;
      if (!reference.startsWith("http://") && !reference.startsWith("https://")) {
        routes.add(new URL(reference, `http://artifact.test${artifact.route}`).pathname);
      }
    }
  }

  return [...routes].sort();
}
