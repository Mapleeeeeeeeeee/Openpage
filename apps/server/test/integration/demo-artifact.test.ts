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
import {
  createApplicationResources,
  type ApplicationResources,
} from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import {
  artifactOperationForRequest,
  buildArtifactServer,
} from "../../src/controllers/artifact-controller.js";
import { AsyncOperationContextStore } from "../../src/observability/operation-context.js";
import { NOOP_METRICS } from "../../src/observability/metrics.js";
import { createRequestObserver } from "../../src/observability/request-observer.js";
import { ArtifactAccessService } from "../../src/services/artifact-access-service.js";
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
  {
    route: "/s/demo/",
    sourcePath: "index.html",
    contentType: "text/html; charset=utf-8",
  },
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
    const rebuiltZipPath = path.join(rootDirectory, "rebuilt.zip");
    const [rebuiltZip, committedZip] = await Promise.all([
      buildDemoZip(rebuiltZipPath),
      readFile(defaultDemoZipPath),
    ]);

    expect(
      rebuiltZip.equals(committedZip),
      "rebuilt Demo bytes differ from the committed archive",
    ).toBe(true);
    expect(
      (await readFile(rebuiltZipPath)).equals(committedZip),
      "persisted rebuilt Demo bytes differ from the committed archive",
    ).toBe(true);

    const discoveredReferencedRoutes = await readDiscoveredLocalReferences();
    expect(discoveredReferencedRoutes).toEqual(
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
    const resources = await createApplicationResources(config, {
      migrationsDirectory,
    });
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
    expect(site.deployments[0]).toMatchObject({
      fileCount: 14,
      sourceKind: "zip",
    });

    const artifactServer = buildArtifactServer({
      artifactAccessService: new ArtifactAccessService({
        repository: resources.repository,
        artifactReader: new FilesystemArtifactReader(dataDirectory),
        clock: { now: () => new Date("2026-08-16T00:00:00.000Z") },
      }),
      requestObserver: createRequestObserver({
        logger: { write() {} },
        contextStore: new AsyncOperationContextStore(),
        operationForRequest: artifactOperationForRequest,
        roots: { appRoot: process.cwd() },
        plane: "artifact",
        metrics: NOOP_METRICS,
      }),
    });
    const address = await artifactServer.listen({ host: "127.0.0.1", port: 0 });
    try {
      for (const expected of expectedArtifacts) {
        const response = await fetch(`${address}${expected.route}`);
        expect(response.status, expected.route).toBe(200);
        expect(response.headers.get("content-type"), expected.route).toBe(
          expected.contentType,
        );
        expect(
          Buffer.from(await response.arrayBuffer()),
          expected.route,
        ).toEqual(
          await readFile(
            path.join(defaultDemoSourceDirectory, expected.sourcePath),
          ),
        );
      }
    } finally {
      artifactServer.server.closeAllConnections();
      await artifactServer.close();
    }
    // Level-9 ZIP rebuild plus 14 real-listener requests can approach 30 seconds
    // when V8 coverage runs concurrently on a cold hosted runner.
  }, 30_000);
});

describe("local reference discovery", () => {
  it.each([
    {
      description: "reads the current dataset URL convention from HTML",
      artifact: { route: "/s/demo/", sourcePath: "index.html" },
      source: '<body data-metrics-url="./data/metrics.json"></body>',
      expected: ["/s/demo/data/metrics.json"],
    },
    {
      description:
        "keeps local CSS URLs and excludes external, data, and fragment URLs",
      artifact: {
        route: "/s/demo/assets/shared.css",
        sourcePath: "assets/shared.css",
      },
      source: [
        '.hero { background-image: url("./images/hero.png"); }',
        '.remote { background-image: url("https://cdn.example.com/remote.png"); }',
        '.inline { background-image: url("data:image/svg+xml,%3Csvg%3E"); }',
        '.fragment { filter: url("#shadow"); }',
      ].join("\n"),
      expected: ["/s/demo/assets/images/hero.png"],
    },
    {
      description:
        "finds literal and constant fetches plus static and dynamic imports",
      artifact: { route: "/s/demo/assets/app.js", sourcePath: "assets/app.js" },
      source: [
        'const metricsUrl = "../data/metrics.json";',
        'const apiUrl = "https://naas.isalman.dev/no";',
        'fetch("../data/literal.json");',
        "fetch(metricsUrl);",
        "fetch(apiUrl);",
        'import helper from "./helper.js";',
        'import("./lazy.js");',
      ].join("\n"),
      expected: [
        "/s/demo/assets/helper.js",
        "/s/demo/assets/lazy.js",
        "/s/demo/data/literal.json",
        "/s/demo/data/metrics.json",
      ],
    },
  ])("$description", ({ artifact, source, expected }) => {
    expect(discoverLocalRoutes(artifact, source)).toEqual(expected);
  });
});

async function readDiscoveredLocalReferences(): Promise<string[]> {
  const routes = new Set<string>();
  for (const artifact of expectedArtifacts) {
    if (!/\.(?:html|css|js)$/.test(artifact.sourcePath)) {
      continue;
    }
    const source = await readFile(
      path.join(defaultDemoSourceDirectory, artifact.sourcePath),
      "utf8",
    );

    for (const route of discoverLocalRoutes(artifact, source)) {
      routes.add(route);
    }
  }

  return [...routes].sort();
}

function discoverLocalRoutes(
  artifact: Pick<ExpectedArtifact, "route" | "sourcePath">,
  source: string,
): string[] {
  return [
    ...new Set(
      extractStaticReferences(artifact.sourcePath, source)
        .map((reference) => reference.trim())
        .filter(isLocalReference)
        .map(
          (reference) =>
            new URL(reference, `http://artifact.test${artifact.route}`)
              .pathname,
        ),
    ),
  ].sort();
}

function extractStaticReferences(sourcePath: string, source: string): string[] {
  if (sourcePath.endsWith(".html")) {
    return extractMatches(source, [
      /(?:href|src)\s*=\s*["']([^"']+)["']/g,
      /data-metrics-url\s*=\s*["']([^"']+)["']/g,
    ]);
  }

  if (sourcePath.endsWith(".css")) {
    return extractMatches(source, [/url\(\s*["']?([^"')]+)["']?\s*\)/g]);
  }

  if (sourcePath.endsWith(".js")) {
    const references = extractMatches(source, [
      /\b(?:fetch|import)\(\s*["'`]([^"'`]+)["'`]/g,
      /\b(?:import|export)\s+(?:[^;\n]*?\s+from\s+)?["']([^"']+)["']/g,
    ]);
    const stringConstants = new Map(
      [
        ...source.matchAll(
          /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*["'`]([^"'`]+)["'`]\s*;/g,
        ),
      ].map((match) => [match[1]!, match[2]!] as const),
    );
    for (const match of source.matchAll(
      /\b(?:fetch|import)\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g,
    )) {
      const reference = stringConstants.get(match[1]!);
      if (reference !== undefined) {
        references.push(reference);
      }
    }
    return references;
  }

  return [];
}

function extractMatches(source: string, patterns: RegExp[]): string[] {
  return patterns.flatMap((pattern) =>
    [...source.matchAll(pattern)].map((match) => match[1]!),
  );
}

function isLocalReference(reference: string): boolean {
  return (
    reference !== "" &&
    !reference.startsWith("#") &&
    !reference.startsWith("//") &&
    !/^[A-Za-z][A-Za-z\d+.-]*:/.test(reference)
  );
}
