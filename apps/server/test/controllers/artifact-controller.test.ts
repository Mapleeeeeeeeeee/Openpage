import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";

import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildArtifactServer,
  type ArtifactControllerDependencies,
} from "../../src/controllers/artifact-controller.js";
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
    const headResponse = await server.inject({ method: "HEAD", url: "/s/demo" });

    expect(getResponse.statusCode).toBe(308);
    expect(getResponse.headers.location).toBe("/s/demo/");
    expect(getResponse.headers["content-type"]).toBe("text/html; charset=utf-8");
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
    expect(headResponse.headers.location).toBe(getResponse.headers.location);
    expect(headResponse.headers["content-type"]).toBe(getResponse.headers["content-type"]);
    expect(headResponse.headers["content-disposition"]).toBe(
      getResponse.headers["content-disposition"],
    );
    expect(headResponse.headers["content-length"]).toBe(getResponse.headers["content-length"]);
    expect(headResponse.headers["cache-control"]).toBe(getResponse.headers["cache-control"]);
    expect(headResponse.headers["referrer-policy"]).toBe(getResponse.headers["referrer-policy"]);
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
    expect(headResponse.headers["content-type"]).toBe(getResponse.headers["content-type"]);
    expect(headResponse.headers["content-length"]).toBe(getResponse.headers["content-length"]);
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

    const redirectResponse = await server.inject({ method: "GET", url: "/s/demo" });

    expect(redirectResponse.statusCode).toBe(308);
    expect(openStreamCalls).toBe(0);

    const headResponse = await server.inject({
      method: "HEAD",
      url: "/s/demo/assets/logo.svg",
    });

    expect(headResponse.statusCode).toBe(200);
    expect(headResponse.headers["content-length"]).toBe(String(Buffer.byteLength(SVG)));
    expect(headResponse.headers["content-type"]).toBe("image/svg+xml; charset=utf-8");
    expect(headResponse.body).toBe("");
    expect(openStreamCalls).toBe(0);

    const getResponse = await server.inject({
      method: "GET",
      url: "/s/demo/assets/logo.svg",
    });

    expect(getResponse.statusCode).toBe(200);
    expect(getResponse.body).toBe(SVG);
    expect(getResponse.headers["content-length"]).toBe(String(Buffer.byteLength(SVG)));
    expect(getResponse.headers["content-type"]).toBe("image/svg+xml; charset=utf-8");
    expect(openStreamCalls).toBe(1);
    expect(accessRepository.lastActivityAt).toBe(FIRST_ACCESS_TIME);
  });

  it("changes ETag when the active deployment changes even for identical file metadata", async () => {
    await createDeployment(SECOND_DEPLOYMENT_ID);
    const sharedMtime = new Date("2026-08-14T08:00:00.000Z");
    await utimes(deploymentFile(FIRST_DEPLOYMENT_ID, "index.html"), sharedMtime, sharedMtime);
    await utimes(deploymentFile(SECOND_DEPLOYMENT_ID, "index.html"), sharedMtime, sharedMtime);
    const server = createServer();

    const firstResponse = await server.inject({ method: "GET", url: "/s/demo/" });
    activeDeploymentId = SECOND_DEPLOYMENT_ID;
    const secondResponse = await server.inject({ method: "GET", url: "/s/demo/" });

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
    ["malformed percent encoding", "/s/demo/assets/%ZZ.js"],
  ])("returns a uniform 404 for %s", async (_caseName, url, deploymentId) => {
    if (deploymentId !== undefined) {
      activeDeploymentId = deploymentId;
    }
    const response = await createServer().inject({ method: "GET", url });

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe("");
    expect(accessRepository.lastActivityAt).toBeNull();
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

    const management = await server.inject({ method: "GET", url: "/api/sites" });
    const directory = await server.inject({ method: "GET", url: "/s/demo/assets/" });
    const corsPreflight = await server.inject({
      method: "OPTIONS",
      url: "/s/demo/",
      headers: { origin: "http://localhost:3000" },
    });

    expect(management.statusCode).toBe(404);
    expect(directory.statusCode).toBe(404);
    expect(directory.body).not.toContain("logo.svg");
    expect(corsPreflight.statusCode).toBe(404);
    expect(corsPreflight.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("logs unexpected reader errors with the request ID without exposing details to clients", async () => {
    const logChunks: string[] = [];
    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        logChunks.push(String(chunk));
        callback();
      },
    });
    const filesystemError = Object.assign(
      new Error(`EACCES: permission denied, open '${path.join(dataDirectory, "artifacts", SITE_ID, "secret.html")}'`),
      { code: "EACCES" },
    );
    const artifactReader: ArtifactReader = {
      read: async () => {
        throw filesystemError;
      },
    };
    const server = createServer(artifactReader, {
      logger: { level: "error", stream: logStream },
    });

    const response = await server.inject({ method: "GET", url: "/s/demo/secret.html" });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Internal Server Error" });
    expect(response.body).not.toContain(filesystemError.message);
    expect(response.body).not.toContain(filesystemError.code);
    expect(response.body).not.toContain(dataDirectory);
    const logs = logChunks.join("");
    expect(logs).toContain(filesystemError.message);
    expect(logs).toContain(filesystemError.code);
    expect(logs).toContain(dataDirectory);
    expect(logs).toContain('"requestId":"req-1"');
  });

  function createServer(
    artifactReader: ArtifactReader = new FilesystemArtifactReader(dataDirectory),
    options: Parameters<typeof buildArtifactServer>[1] = {},
  ): FastifyInstance {
    const artifactAccessService = new ArtifactAccessService({
      artifactReader,
      repository: accessRepository,
      clock: { now: () => new Date(accessedAt) },
    });
    const dependencies: ArtifactControllerDependencies = {
      artifactAccessService,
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
    await writeFile(deploymentFile(deploymentId, "guide/index.html"), "guide index");
  }

  function deploymentFile(deploymentId: string, relativePath: string): string {
    return path.join(dataDirectory, "artifacts", SITE_ID, deploymentId, relativePath);
  }
});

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

function expectArtifactHeaders(headers: Record<string, string | string[] | undefined>): void {
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["cache-control"]).toBe("no-cache");
  expect(headers.etag).toMatch(/^"[A-Za-z0-9_-]+"$/u);
}

async function sendRawHttpRequest(address: string, request: string): Promise<string> {
  const url = new URL(address);
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    socket.on("connect", () => socket.end(request));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}
