import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildArtifactServer,
  artifactOperationForRequest,
  type ArtifactControllerDependencies,
} from "../../src/controllers/artifact-controller.js";
import { AsyncOperationContextStore } from "../../src/observability/operation-context.js";
import { ApplicationMetrics } from "../../src/observability/metrics.js";
import {
  createRequestObserver,
  type RequestObserver,
} from "../../src/observability/request-observer.js";
import type { OperationalEventInput } from "../../src/observability/structured-logger.js";
import type { ArtifactCandidate } from "../../src/repositories/site-repository.js";
import { ArtifactAccessService } from "../../src/services/artifact-access-service.js";
import {
  FilesystemArtifactReader,
  type ArtifactReader,
} from "../../src/storage/artifact-reader.js";

const SITE_ID = "11111111-1111-4111-8111-111111111111";
const FIRST_DEPLOYMENT_ID = "22222222-2222-4222-8222-222222222222";
const SECOND_DEPLOYMENT_ID = "33333333-3333-4333-8333-333333333333";
const HTML = '<!doctype html><img src="assets/logo.svg">';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
const FIRST_ACCESS_TIME = "2026-08-15T03:04:05.000Z";
const SECOND_ACCESS_TIME = "2026-08-15T03:05:06.000Z";
const EXPECTED_ROBOTS_POLICY = "noindex, nofollow, noarchive, nosnippet";
const EXPECTED_ROBOTS_BODY = "User-agent: *\nDisallow: /\n";

describe("artifact server", () => {
  let dataDirectory: string;
  let activeDeploymentId: string;
  let accessedAt: string;
  let accessRepository: TestAccessRepository;
  let servers: FastifyInstance[];

  beforeEach(async () => {
    dataDirectory = await mkdtemp(path.join(tmpdir(), "artifact-controller-"));
    activeDeploymentId = FIRST_DEPLOYMENT_ID;
    accessedAt = FIRST_ACCESS_TIME;
    accessRepository = new TestAccessRepository(() => activeDeploymentId);
    servers = [];
    await createDeployment(FIRST_DEPLOYMENT_ID);
  });

  afterEach(async () => {
    await Promise.all(servers.map(async (server) => server.close()));
    await rm(dataDirectory, { recursive: true, force: true });
  });

  it("redirects the site URL with an inline HTML fallback for GET and matching headers for HEAD", async () => {
    const server = createServer();
    const getResponse = await server.inject({ method: "GET", url: "/s/demo" });
    expect(accessRepository.lastActivityAt).toBe(FIRST_ACCESS_TIME);
    accessedAt = SECOND_ACCESS_TIME;
    const headResponse = await server.inject({
      method: "HEAD",
      url: "/s/demo",
    });

    expect(getResponse.statusCode).toBe(308);
    expect(getResponse.headers["x-request-id"]).toMatch(/^req-[0-9a-z]+$/u);
    expect(getResponse.headers.location).toBe("/s/demo/");
    expect(getResponse.headers["content-type"]).toBe(
      "text/html; charset=utf-8",
    );
    expect(getResponse.headers["content-disposition"]).toBe("inline");
    expect(getResponse.headers["cache-control"]).toBe("no-store");
    expect(getResponse.headers["referrer-policy"]).toBe("no-referrer");
    expect(getResponse.headers["x-content-type-options"]).toBe("nosniff");
    expect(getResponse.body).toContain('<a href="/s/demo/">Continue</a>');
    expect(getResponse.body.length).toBeGreaterThan(0);
    expect(getResponse.headers["content-length"]).toBe(
      String(Buffer.byteLength(getResponse.body)),
    );

    expect(headResponse.statusCode).toBe(getResponse.statusCode);
    expect(headResponse.headers["x-request-id"]).toMatch(/^req-[0-9a-z]+$/u);
    expect(headResponse.headers["x-request-id"]).not.toBe(
      getResponse.headers["x-request-id"],
    );
    expect(headResponse.headers.location).toBe(getResponse.headers.location);
    expect(headResponse.headers["content-type"]).toBe(
      getResponse.headers["content-type"],
    );
    expect(headResponse.headers["content-disposition"]).toBe(
      getResponse.headers["content-disposition"],
    );
    expect(headResponse.headers["content-length"]).toBe(
      getResponse.headers["content-length"],
    );
    expect(headResponse.headers["cache-control"]).toBe(
      getResponse.headers["cache-control"],
    );
    expect(headResponse.headers["referrer-policy"]).toBe(
      getResponse.headers["referrer-policy"],
    );
    expect(headResponse.headers["x-content-type-options"]).toBe(
      getResponse.headers["x-content-type-options"],
    );
    expect(headResponse.body).toBe("");
    expect(accessRepository.lastActivityAt).toBe(SECOND_ACCESS_TIME);
  });

  it.each(["GET", "HEAD"] as const)(
    "returns 404 for %s root probes when index.html is missing",
    async (method) => {
      await rm(deploymentFile(FIRST_DEPLOYMENT_ID, "index.html"));

      const response = await createServer().inject({ method, url: "/s/demo" });

      expect(response.statusCode).toBe(404);
      expect(response.headers.location).toBeUndefined();
      expect(response.body).toBe("");
      expect(accessRepository.lastActivityAt).toBeNull();
    },
  );

  it("serves the root, nested assets, and directory index with artifact headers", async () => {
    const server = createServer();

    const root = await server.inject({ method: "GET", url: "/s/demo/" });
    expect(root.statusCode).toBe(200);
    expect(root.body).toBe(HTML);
    expect(root.headers["content-type"]).toBe("text/html; charset=utf-8");
    expectArtifactHeaders(root.headers);

    const asset = await server.inject({
      method: "GET",
      url: "/s/demo/assets/logo.svg?cache-bust=1",
    });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe(SVG);
    expect(asset.headers["content-type"]).toBe("image/svg+xml; charset=utf-8");
    expectArtifactHeaders(asset.headers);

    const directory = await server.inject({
      method: "GET",
      url: "/s/demo/guide/",
    });
    expect(directory.statusCode).toBe(200);
    expect(directory.body).toBe("guide index");
    expect(accessRepository.lastActivityAt).toBe(FIRST_ACCESS_TIME);
  });

  it("returns GET headers for HEAD without a response body", async () => {
    const server = createServer();
    const getResponse = await server.inject({
      method: "GET",
      url: "/s/demo/assets/logo.svg",
    });
    const headResponse = await server.inject({
      method: "HEAD",
      url: "/s/demo/assets/logo.svg",
    });

    expect(headResponse.statusCode).toBe(getResponse.statusCode);
    expect(headResponse.headers["content-type"]).toBe(
      getResponse.headers["content-type"],
    );
    expect(headResponse.headers["content-length"]).toBe(
      getResponse.headers["content-length"],
    );
    expect(headResponse.headers.etag).toBe(getResponse.headers.etag);
    expectArtifactHeaders(headResponse.headers);
    expect(headResponse.body).toBe("");
  });

  it("does not open an artifact stream for HEAD and opens it once for GET", async () => {
    let openStreamCalls = 0;
    const reader: ArtifactReader = {
      read: async () => ({
        openStream: () => {
          openStreamCalls += 1;
          return Readable.from([SVG]);
        },
        size: Buffer.byteLength(SVG),
        mtimeMs: 0,
        contentType: "image/svg+xml; charset=utf-8",
        etag: '"head-lifecycle"',
      }),
    };
    const server = createServer(reader);

    const redirectResponse = await server.inject({
      method: "GET",
      url: "/s/demo",
    });

    expect(redirectResponse.statusCode).toBe(308);
    expect(openStreamCalls).toBe(0);

    const headResponse = await server.inject({
      method: "HEAD",
      url: "/s/demo/assets/logo.svg",
    });

    expect(headResponse.statusCode).toBe(200);
    expect(headResponse.headers["content-length"]).toBe(
      String(Buffer.byteLength(SVG)),
    );
    expect(headResponse.headers["content-type"]).toBe(
      "image/svg+xml; charset=utf-8",
    );
    expect(headResponse.body).toBe("");
    expect(openStreamCalls).toBe(0);

    const getResponse = await server.inject({
      method: "GET",
      url: "/s/demo/assets/logo.svg",
    });

    expect(getResponse.statusCode).toBe(200);
    expect(getResponse.body).toBe(SVG);
    expect(getResponse.headers["content-length"]).toBe(
      String(Buffer.byteLength(SVG)),
    );
    expect(getResponse.headers["content-type"]).toBe(
      "image/svg+xml; charset=utf-8",
    );
    expect(openStreamCalls).toBe(1);
    expect(accessRepository.lastActivityAt).toBe(FIRST_ACCESS_TIME);
  });

  it("counts body chunks actually emitted for GET, keeps HEAD at zero, and stops below size on abort", async () => {
    const metrics = new ApplicationMetrics();
    let resolveCompleteBody!: (bytes: number) => void;
    let resolveAbortedBody!: (bytes: number) => void;
    const completeBodyFinalized = new Promise<number>((resolve) => {
      resolveCompleteBody = resolve;
    });
    const abortedBodyFinalized = new Promise<number>((resolve) => {
      resolveAbortedBody = resolve;
    });
    let finalizedBodies = 0;
    const observedMetrics = new Proxy(metrics, {
      get(target, property) {
        if (property === "artifactBytesServed") {
          return (method: "GET", bytes: number): void => {
            target.artifactBytesServed(method, bytes);
            finalizedBodies += 1;
            if (finalizedBodies === 1) resolveCompleteBody(bytes);
            if (finalizedBodies === 2) resolveAbortedBody(bytes);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const chunk = Buffer.alloc(1_024, 7);
    const size = chunk.length * 10;
    let partialMode = false;
    let releaseNextChunk!: () => void;
    const nextChunkBarrier = new Promise<void>((resolve) => {
      releaseNextChunk = resolve;
    });
    const reader: ArtifactReader = {
      read: async () => ({
        openStream: () =>
          Readable.from(
            (async function* () {
              for (let index = 0; index < 10; index += 1) {
                yield chunk;
                if (partialMode && index === 0) await nextChunkBarrier;
              }
            })(),
          ),
        size,
        mtimeMs: 0,
        contentType: "text/html; charset=utf-8",
        etag: '"counted-stream"',
      }),
    };
    const observer = createRequestObserver({
      logger: { write() {} },
      contextStore: new AsyncOperationContextStore(),
      operationForRequest: artifactOperationForRequest,
      roots: { appRoot: process.cwd() },
      plane: "artifact",
      metrics: observedMetrics,
    });
    const server = createServer(reader, {}, observer);
    const address = await server.listen({ host: "127.0.0.1", port: 0 });

    const complete = await fetch(new URL("/s/demo/file.html", address));
    expect((await complete.arrayBuffer()).byteLength).toBe(size);
    await expect(completeBodyFinalized).resolves.toBe(size);
    const afterGet = metricValue(
      await metrics.registry.metrics(),
      'page_artifact_bytes_served_total{method="GET"}',
    );
    expect(afterGet).toBe(size);

    const head = await fetch(new URL("/s/demo/file.html", address), {
      method: "HEAD",
    });
    expect(await head.text()).toBe("");
    expect(
      metricValue(
        await metrics.registry.metrics(),
        'page_artifact_bytes_served_total{method="GET"}',
      ),
    ).toBe(size);

    partialMode = true;
    let clientReceivedBytes = 0;
    await new Promise<void>((resolve, reject) => {
      const request = httpGet(
        new URL("/s/demo/file.html", address),
        (response) => {
          response.once("data", (received: Buffer) => {
            clientReceivedBytes += received.length;
            response.destroy();
            resolve();
          });
        },
      );
      request.once("error", reject);
    });
    await expect(abortedBodyFinalized).resolves.toBe(clientReceivedBytes);
    const afterAbort = metricValue(
      await metrics.registry.metrics(),
      'page_artifact_bytes_served_total{method="GET"}',
    );
    expect(afterAbort - size).toBe(clientReceivedBytes);
    releaseNextChunk();
  });

  it("changes ETag when the active deployment changes even for identical file metadata", async () => {
    await createDeployment(SECOND_DEPLOYMENT_ID);
    const sharedMtime = new Date("2026-08-14T08:00:00.000Z");
    await utimes(
      deploymentFile(FIRST_DEPLOYMENT_ID, "index.html"),
      sharedMtime,
      sharedMtime,
    );
    await utimes(
      deploymentFile(SECOND_DEPLOYMENT_ID, "index.html"),
      sharedMtime,
      sharedMtime,
    );
    const server = createServer();

    const firstResponse = await server.inject({
      method: "GET",
      url: "/s/demo/",
    });
    activeDeploymentId = SECOND_DEPLOYMENT_ID;
    const secondResponse = await server.inject({
      method: "GET",
      url: "/s/demo/",
    });

    expect(firstResponse.headers.etag).toBeDefined();
    expect(secondResponse.headers.etag).toBeDefined();
    expect(secondResponse.headers.etag).not.toBe(firstResponse.headers.etag);
  });

  it.each([
    ["missing root site", "/s/unknown"],
    ["missing site", "/s/unknown/"],
    ["missing deployment", "/s/demo/", SECOND_DEPLOYMENT_ID],
    ["missing file", "/s/demo/missing.html"],
    ["directory without an index", "/s/demo/assets/"],
    ["SPA fallback", "/s/demo/application-route"],
    ["encoded forward slash", "/s/demo/assets%2flogo.svg"],
    ["encoded backslash", "/s/demo/assets%5Clogo.svg"],
    ["NUL", "/s/demo/assets/%00secret.js"],
  ])("returns a uniform 404 for %s", async (_caseName, url, deploymentId) => {
    if (deploymentId !== undefined) {
      activeDeploymentId = deploymentId;
    }
    const response = await createServer().inject({ method: "GET", url });

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe("");
    expect(accessRepository.lastActivityAt).toBeNull();
  });

  it("returns the artifact malformed-URL policy before route resolution", async () => {
    const metrics = new ApplicationMetrics();
    const events: OperationalEventInput[] = [];
    const observer = createRequestObserver({
      logger: { write: (event) => events.push(event) },
      contextStore: new AsyncOperationContextStore(),
      operationForRequest: artifactOperationForRequest,
      roots: { appRoot: process.cwd() },
      plane: "artifact",
      metrics,
    });
    const response = await createServer(undefined, {}, observer).inject({
      method: "GET",
      url: "/s/demo/assets/%ZZ.js",
    });

    expect(response.statusCode).toBe(400);
    expect(response.body).toBe("");
    expect(response.headers["x-robots-tag"]).toBe(EXPECTED_ROBOTS_POLICY);
    expect(response.headers["x-request-id"]).toMatch(UUID_PATTERN);
    expect(accessRepository.lastActivityAt).toBeNull();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: "info",
      component: "artifact",
      event: "request.completed",
      operation: "artifactNotFound",
      requestId: response.headers["x-request-id"],
      outcome: "rejected",
      statusClass: "4xx",
      errorCode: "INVALID_INPUT",
    });
    expect(JSON.stringify(events[0])).not.toContain("%ZZ");
    const exposition = await metrics.registry.metrics();
    expect(exposition).toContain(
      'page_http_requests_total{plane="artifact",operation="artifactNotFound",method="GET",status_class="4xx",outcome="rejected"} 1',
    );
  });

  it.each([
    ["missing root site", "/s/unknown"],
    ["missing nested site", "/s/unknown/index.html"],
    ["missing artifact path", "/s/demo/missing.html"],
  ])(
    "returns a bodyless HEAD 404 without activity for %s",
    async (_caseName, url) => {
      const response = await createServer().inject({ method: "HEAD", url });

      expect(response.statusCode).toBe(404);
      expect(response.body).toBe("");
      expect(accessRepository.lastActivityAt).toBeNull();
    },
  );

  it.each([
    ["GET root redirect", "GET", "/s/demo"],
    ["HEAD root redirect", "HEAD", "/s/demo"],
    ["GET root artifact", "GET", "/s/demo/"],
    ["HEAD nested artifact", "HEAD", "/s/demo/assets/logo.svg"],
  ] as const)(
    "returns the same 404 and does not record activity for an expired %s",
    async (_caseName, method, url) => {
      accessRepository.isActive = false;

      const response = await createServer().inject({ method, url });

      expect(response.statusCode).toBe(404);
      expect(response.body).toBe("");
      expect(accessRepository.lastActivityAt).toBeNull();
    },
  );

  it.each([
    ["GET root redirect", "GET", "/s/demo"],
    ["HEAD root redirect", "HEAD", "/s/demo"],
    ["GET nested artifact", "GET", "/s/demo/assets/logo.svg"],
    ["HEAD nested artifact", "HEAD", "/s/demo/assets/logo.svg"],
  ] as const)(
    "returns 404 without activity when a deployment changes during %s",
    async (_caseName, method, url) => {
      accessRepository.beforeRecord = () => {
        activeDeploymentId = SECOND_DEPLOYMENT_ID;
      };

      const response = await createServer().inject({ method, url });

      expect(response.statusCode).toBe(404);
      expect(response.body).toBe("");
      expect(accessRepository.lastActivityAt).toBeNull();
    },
  );

  it("rejects an unnormalized parent path sent over HTTP", async () => {
    const server = createServer();
    const address = await server.listen({ host: "127.0.0.1", port: 0 });

    const response = await sendRawHttpRequest(
      address,
      "GET /s/demo/../secret.html HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    );

    expect(response).toMatch(/^HTTP\/1\.1 404 /u);
  });

  it("does not expose management routes, directory listings, or CORS", async () => {
    const server = createServer();

    const management = await server.inject({
      method: "GET",
      url: "/api/sites",
    });
    const directory = await server.inject({
      method: "GET",
      url: "/s/demo/assets/",
    });
    const corsPreflight = await server.inject({
      method: "OPTIONS",
      url: "/s/demo/",
      headers: { origin: "http://localhost:3000" },
    });

    expect(management.statusCode).toBe(404);
    expect(directory.statusCode).toBe(404);
    expect(directory.body).not.toContain("logo.svg");
    expect(corsPreflight.statusCode).toBe(404);
    expect(
      corsPreflight.headers["access-control-allow-origin"],
    ).toBeUndefined();
  });

  it("logs sanitized unexpected reader errors with the request ID without exposing details to clients", async () => {
    const events: OperationalEventInput[] = [];
    const filesystemError = Object.assign(
      new Error(
        `EACCES: permission denied, open '${path.join(dataDirectory, "artifacts", SITE_ID, "secret.html")}'`,
      ),
      { code: "EACCES" },
    );
    const artifactReader: ArtifactReader = {
      read: async () => {
        throw filesystemError;
      },
    };
    const requestObserver = createRequestObserver({
      logger: { write: (event) => events.push(event) },
      contextStore: new AsyncOperationContextStore(),
      operationForRequest: artifactOperationForRequest,
      roots: { appRoot: process.cwd(), dataDirectory },
    });
    const server = createServer(artifactReader, {}, requestObserver);

    const response = await server.inject({
      method: "GET",
      url: "/s/demo/secret.html",
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Internal Server Error" });
    expect(response.body).not.toContain(filesystemError.message);
    expect(response.body).not.toContain(filesystemError.code);
    expect(response.body).not.toContain(dataDirectory);
    expect(response.headers["x-request-id"]).toBe("req-1");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      requestId: "req-1",
      operation: "getArtifact",
      outcome: "failed",
      error: { systemCode: "EACCES" },
    });
    expect(JSON.stringify(events)).not.toContain(filesystemError.message);
    expect(JSON.stringify(events)).not.toContain(dataDirectory);
  });

  it("applies the complete no-index policy to every artifact response boundary", async () => {
    const server = createServer();
    server.get("/__test/throw", async () => {
      throw new Error("forced artifact route failure");
    });
    const address = await server.listen({ host: "127.0.0.1", port: 0 });
    const cases = [
      { path: "/s/demo", method: "GET", expectedStatus: 308 },
      { path: "/s/demo", method: "HEAD", expectedStatus: 308 },
      { path: "/s/demo/", method: "GET", expectedStatus: 200 },
      { path: "/s/demo/", method: "HEAD", expectedStatus: 200 },
      {
        path: "/s/demo/assets/logo.svg",
        method: "GET",
        expectedStatus: 200,
      },
      {
        path: "/s/demo/assets/logo.svg",
        method: "HEAD",
        expectedStatus: 200,
      },
      { path: "/ordinary-404", method: "GET", expectedStatus: 404 },
      { path: "/ordinary-404", method: "HEAD", expectedStatus: 404 },
      { path: "/__test/throw", method: "GET", expectedStatus: 500 },
    ] as const;
    const results = await Promise.all(
      cases.map(async (testCase) => ({
        testCase,
        response: await fetch(new URL(testCase.path, address), {
          method: testCase.method,
          redirect: "manual",
        }),
      })),
    );

    for (const { testCase, response } of results) {
      expect(response.status, `${testCase.method} ${testCase.path}`).toBe(
        testCase.expectedStatus,
      );
      expect(response.headers.get("x-robots-tag")).toBe(EXPECTED_ROBOTS_POLICY);
    }
    for (const { testCase, response } of results.filter(
      ({ testCase }) => testCase.method === "HEAD",
    )) {
      expect(await response.text(), `${testCase.method} ${testCase.path}`).toBe(
        "",
      );
    }
    const forcedFailure = results.find(
      ({ testCase }) => testCase.path === "/__test/throw",
    );
    expect(forcedFailure).toBeDefined();
    expect(forcedFailure?.response.status).toBe(500);
    expect(forcedFailure?.response.headers.get("x-robots-tag")).toBe(
      EXPECTED_ROBOTS_POLICY,
    );
    expect(await forcedFailure?.response.text()).toBe(
      JSON.stringify({ error: "Internal Server Error" }),
    );

    const malformed = await sendRawHttpRequest(
      address,
      "GET /s/demo/%ZZ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    );
    expect(malformed).toMatch(/^HTTP\/1\.1 400 /u);
    expect(malformed.toLowerCase()).toContain(
      `x-robots-tag: ${EXPECTED_ROBOTS_POLICY}`,
    );
  });

  it("serves an exact crawler exclusion policy for GET and bodyless HEAD", async () => {
    const server = createServer();
    const address = await server.listen({ host: "127.0.0.1", port: 0 });
    const getResponse = await fetch(new URL("/robots.txt", address));
    const headResponse = await fetch(new URL("/robots.txt", address), {
      method: "HEAD",
    });

    expect(getResponse.status).toBe(200);
    expect(await getResponse.text()).toBe(EXPECTED_ROBOTS_BODY);
    expect(getResponse.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(getResponse.headers.get("content-length")).toBe(
      String(Buffer.byteLength(EXPECTED_ROBOTS_BODY)),
    );
    expect(getResponse.headers.get("x-robots-tag")).toBe(
      EXPECTED_ROBOTS_POLICY,
    );
    expect(headResponse.status).toBe(200);
    expect(headResponse.headers.get("content-length")).toBe(
      getResponse.headers.get("content-length"),
    );
    expect(headResponse.headers.get("content-type")).toBe(
      getResponse.headers.get("content-type"),
    );
    expect(headResponse.headers.get("x-robots-tag")).toBe(
      EXPECTED_ROBOTS_POLICY,
    );
    expect(await headResponse.text()).toBe("");
  });

  function createServer(
    artifactReader: ArtifactReader | undefined = undefined,
    options: Parameters<typeof buildArtifactServer>[1] = {},
    requestObserver?: RequestObserver,
  ): FastifyInstance {
    const artifactAccessService = new ArtifactAccessService({
      artifactReader:
        artifactReader ?? new FilesystemArtifactReader(dataDirectory),
      repository: accessRepository,
      clock: { now: () => new Date(accessedAt) },
    });
    const dependencies: ArtifactControllerDependencies = {
      artifactAccessService,
      requestObserver:
        requestObserver ??
        createRequestObserver({
          logger: { write() {} },
          contextStore: new AsyncOperationContextStore(),
          operationForRequest: artifactOperationForRequest,
          roots: { appRoot: process.cwd() },
          plane: "artifact",
        }),
    };
    const server = buildArtifactServer(dependencies, options);
    servers.push(server);
    return server;
  }

  async function createDeployment(deploymentId: string): Promise<void> {
    await mkdir(deploymentFile(deploymentId, "assets"), { recursive: true });
    await mkdir(deploymentFile(deploymentId, "guide"), { recursive: true });
    await writeFile(deploymentFile(deploymentId, "index.html"), HTML);
    await writeFile(deploymentFile(deploymentId, "assets/logo.svg"), SVG);
    await writeFile(
      deploymentFile(deploymentId, "guide/index.html"),
      "guide index",
    );
  }

  function deploymentFile(deploymentId: string, relativePath: string): string {
    return path.join(
      dataDirectory,
      "artifacts",
      SITE_ID,
      deploymentId,
      relativePath,
    );
  }
});

function metricValue(exposition: string, series: string): number {
  const line = exposition
    .split("\n")
    .find((candidate) => candidate.startsWith(`${series} `));
  if (line === undefined) throw new Error(`Missing metric series ${series}`);
  return Number(line.slice(series.length + 1));
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

class TestAccessRepository {
  isActive = true;
  lastActivityAt: string | null = null;
  beforeRecord?: () => void;

  public constructor(readonly currentDeploymentId: () => string) {}

  findArtifactCandidateBySlug(slug: string): ArtifactCandidate | null {
    if (!this.isActive || slug.toLowerCase() !== "demo") {
      return null;
    }
    return {
      siteId: SITE_ID,
      activeDeploymentId: this.currentDeploymentId(),
    };
  }

  recordArtifactAccess(input: {
    siteId: string;
    expectedDeploymentId: string;
    accessedAt: string;
  }): boolean {
    this.beforeRecord?.();
    if (
      !this.isActive ||
      input.siteId !== SITE_ID ||
      input.expectedDeploymentId !== this.currentDeploymentId()
    ) {
      return false;
    }
    this.lastActivityAt = input.accessedAt;
    return true;
  }
}

function expectArtifactHeaders(
  headers: Record<string, string | string[] | undefined>,
): void {
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["cache-control"]).toBe("no-cache");
  expect(headers["x-robots-tag"]).toBe(EXPECTED_ROBOTS_POLICY);
  expect(headers.etag).toMatch(/^"[A-Za-z0-9_-]+"$/u);
}

async function sendRawHttpRequest(
  address: string,
  request: string,
): Promise<string> {
  const url = new URL(address);
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = createConnection({
      host: url.hostname,
      port: Number(url.port),
    });
    socket.on("connect", () => socket.end(request));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}
