import type { ReadStream } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request as createHttpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import {
  errorResponseSchema,
  type SiteDetailResponse,
  type SiteListResponse,
} from "@static-html-publishing/contracts";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import {
  DeploymentNotFoundError,
  InvalidArtifactError,
  LimitExceededError,
  SiteNotFoundError,
  SlugConflictDomainError,
} from "../domain/errors.js";
import { DEFAULT_UPLOAD_POLICY } from "../storage/upload-policy.js";
import { registerSiteController, type SiteControllerOptions } from "./site-controller.js";

const SITE_ID = "11111111-1111-4111-8111-111111111111";
const DEPLOYMENT_ID = "22222222-2222-4222-8222-222222222222";
const CREATED_AT = "2026-08-14T04:00:00.000Z";

const siteDetail: SiteDetailResponse = {
  id: SITE_ID,
  name: "Design review",
  slug: "design-review",
  isSystem: false,
  artifactUrl: "http://127.0.0.1:3001/s/design-review/",
  activeDeploymentId: DEPLOYMENT_ID,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  deployments: [
    {
      id: DEPLOYMENT_ID,
      versionNumber: 1,
      sourceKind: "html",
      sourceFilename: "index.html",
      fileCount: 1,
      totalBytes: 15,
      createdAt: CREATED_AT,
      isActive: true,
    },
  ],
};

function createServices(overrides: Partial<SiteControllerOptions> = {}) {
  const publishingService = {
    createSite: vi.fn(async (input) => {
      await consume(input.upload.stream);
      return siteDetail;
    }),
    publishDeployment: vi.fn(async (_siteId, upload) => {
      await consume(upload.stream);
      return siteDetail;
    }),
    rollback: vi.fn(async () => siteDetail),
    deleteSite: vi.fn(async () => undefined),
  } satisfies SiteControllerOptions["publishingService"];
  const queryService = {
    listSites: vi.fn((): SiteListResponse => ({ sites: [siteDetail] })),
    getSite: vi.fn(() => siteDetail),
  } satisfies SiteControllerOptions["queryService"];

  return {
    publishingService,
    queryService,
    healthCheck: vi.fn(),
    maxUploadBytes: DEFAULT_UPLOAD_POLICY.maxUploadBytes,
    ...overrides,
  } satisfies SiteControllerOptions;
}

async function createApp(options: SiteControllerOptions = createServices()) {
  const app = Fastify({ logger: false });
  await registerSiteController(app, options);
  await app.ready();
  return app;
}

async function consume(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

type MultipartPart =
  | { type: "field"; name: string; value: string }
  | { type: "file"; name: string; filename: string; value: string };

function multipartPayload(parts: readonly MultipartPart[]) {
  const boundary = "codex-management-api-boundary";
  const segments = parts.flatMap((part) => {
    if (part.type === "field") {
      return [
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`,
      ];
    }
    return [
      `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      part.value,
      "\r\n",
    ];
  });
  segments.push(`--${boundary}--\r\n`);
  return {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: Readable.from(segments),
  };
}

async function sendRawHttpRequest(
  port: number,
  payload: Buffer,
  boundary: string,
): Promise<{ statusCode: number | undefined; body: string }> {
  return await new Promise((resolve, reject) => {
    const request = createHttpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/api/sites",
        method: "POST",
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
          "content-length": payload.length,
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
    request.end(payload);
  });
}

describe("management API", () => {
  it("reports healthy only after the readiness check succeeds", async () => {
    const services = createServices();
    const app = await createApp(services);

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    expect(services.healthCheck).toHaveBeenCalledOnce();
    await app.close();
  });

  it("returns 503 without exposing a failed health-check error", async () => {
    const services = createServices({
      healthCheck: vi.fn(() => {
        throw new Error("database path is secret");
      }),
    });
    const app = await createApp(services);

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: { code: "INTERNAL_ERROR", message: "Service unavailable" },
    });
    expect(response.body).not.toContain("database path is secret");
    await app.close();
  });

  it("lists and retrieves sites through the shared response contracts", async () => {
    const app = await createApp();

    const listResponse = await app.inject({ method: "GET", url: "/api/sites" });
    const detailResponse = await app.inject({
      method: "GET",
      url: `/api/sites/${SITE_ID}`,
    });

    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json()).toEqual({
      sites: [
        {
          id: SITE_ID,
          name: "Design review",
          slug: "design-review",
          isSystem: false,
          artifactUrl: "http://127.0.0.1:3001/s/design-review/",
          activeDeploymentId: DEPLOYMENT_ID,
          createdAt: CREATED_AT,
          updatedAt: CREATED_AT,
        },
      ],
    });
    expect(detailResponse.statusCode).toBe(200);
    expect(detailResponse.json()).toEqual(siteDetail);
    await app.close();
  });

  it("streams a valid create multipart request into the publishing service", async () => {
    const services = createServices();
    const app = await createApp(services);
    const multipart = multipartPayload([
      { type: "field", name: "name", value: " Design review " },
      { type: "field", name: "slug", value: "design-review" },
      { type: "file", name: "artifact", filename: "index.html", value: "<h1>Hello</h1>" },
    ]);

    const response = await app.inject({ method: "POST", url: "/api/sites", ...multipart });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual(siteDetail);
    expect(services.publishingService.createSite).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Design review", slug: "design-review" }),
    );
    await app.close();
  });

  it.each([
    {
      name: "missing field",
      parts: [
        { type: "field", name: "name", value: "Review" },
        { type: "file", name: "artifact", filename: "index.html", value: "ok" },
      ] satisfies MultipartPart[],
    },
    {
      name: "duplicate field",
      parts: [
        { type: "field", name: "name", value: "Review" },
        { type: "field", name: "name", value: "Again" },
        { type: "field", name: "slug", value: "review" },
        { type: "file", name: "artifact", filename: "index.html", value: "ok" },
      ] satisfies MultipartPart[],
    },
    {
      name: "unknown field after the file",
      parts: [
        { type: "field", name: "name", value: "Review" },
        { type: "field", name: "slug", value: "review" },
        { type: "file", name: "artifact", filename: "index.html", value: "ok" },
        { type: "field", name: "extra", value: "no" },
      ] satisfies MultipartPart[],
    },
    {
      name: "second file",
      parts: [
        { type: "field", name: "name", value: "Review" },
        { type: "field", name: "slug", value: "review" },
        { type: "file", name: "artifact", filename: "index.html", value: "ok" },
        { type: "file", name: "artifact", filename: "second.html", value: "no" },
      ] satisfies MultipartPart[],
    },
  ])("rejects $name without publishing", async ({ parts }) => {
    const services = createServices();
    const app = await createApp(services);

    const response = await app.inject({
      method: "POST",
      url: "/api/sites",
      ...multipartPayload(parts),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("INVALID_INPUT");
    expect(services.publishingService.createSite).not.toHaveBeenCalled();
    await app.close();
  });

  it("maps a multipart file-size limit to 413", async () => {
    const services = createServices({ maxUploadBytes: 4 });
    const app = await createApp(services);

    const response = await app.inject({
      method: "POST",
      url: "/api/sites",
      ...multipartPayload([
        { type: "field", name: "name", value: "Review" },
        { type: "field", name: "slug", value: "review" },
        { type: "file", name: "artifact", filename: "index.html", value: "12345" },
      ]),
    });

    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({
      error: {
        code: "LIMIT_EXCEEDED",
        message: "Upload exceeds the maximum size of 4 bytes",
        details: { limit: "uploadBytes", maximum: 4 },
      },
    });
    expect(services.publishingService.createSite).not.toHaveBeenCalled();
    await app.close();
  });

  it("removes staged bytes when validation fails after receiving the artifact", async () => {
    const stagingDirectory = await mkdtemp(join(tmpdir(), "management-api-test-"));
    const services = createServices({ multipartStagingDirectory: stagingDirectory });
    const app = await createApp(services);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/sites",
        ...multipartPayload([
          { type: "field", name: "name", value: "Review" },
          { type: "field", name: "slug", value: "review" },
          { type: "file", name: "artifact", filename: "index.html", value: "secret" },
          { type: "field", name: "extra", value: "invalid" },
        ]),
      });

      expect(response.statusCode).toBe(400);
      expect(await readdir(stagingDirectory)).toEqual([]);
    } finally {
      await app.close();
      await rm(stagingDirectory, { recursive: true, force: true });
    }
  });

  it("closes the staged file stream when artifact validation rejects before consuming it", async () => {
    const stagingDirectory = await mkdtemp(join(tmpdir(), "management-api-test-"));
    let stagedStream: ReadStream | undefined;
    const services = createServices();
    services.publishingService.createSite.mockImplementationOnce(async (input) => {
      stagedStream = input.upload.stream as ReadStream;
      throw new InvalidArtifactError("Unsupported upload filename");
    });
    const app = await createApp({
      ...services,
      multipartStagingDirectory: stagingDirectory,
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/sites",
        ...multipartPayload([
          { type: "field", name: "name", value: "Review" },
          { type: "field", name: "slug", value: "review" },
          { type: "file", name: "artifact", filename: "notes.txt", value: "no" },
        ]),
      });

      expect(response.statusCode).toBe(422);
      expect(stagedStream).toBeDefined();
      expect(stagedStream?.destroyed).toBe(true);
      expect(stagedStream?.closed).toBe(true);
      expect(await readdir(stagingDirectory)).toEqual([]);
    } finally {
      await app.close();
      await rm(stagingDirectory, { recursive: true, force: true });
    }
  });

  it("rejects a multipart stream that closes before its final boundary", async () => {
    const services = createServices();
    const app = await createApp(services);
    const boundary = "truncated-management-upload";
    const payload = Buffer.from([
      `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\nReview\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="slug"\r\n\r\nreview\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="artifact"; filename="index.html"\r\nContent-Type: text/html\r\n\r\n<h1>cut off`,
    ].join(""));

    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Test server did not bind a TCP port");
    }
    const response = await sendRawHttpRequest(address.port, payload, boundary);

    expect(response.statusCode).toBe(422);
    expect(errorResponseSchema.parse(JSON.parse(response.body))).toEqual({
      error: {
        code: "INVALID_ARTIFACT",
        message: "Upload stream was truncated",
      },
    });
    expect(services.publishingService.createSite).not.toHaveBeenCalled();
    await app.close();
  });

  it("publishes, rolls back, and deletes a site", async () => {
    const services = createServices();
    const app = await createApp(services);

    const publishResponse = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/deployments`,
      ...multipartPayload([
        { type: "file", name: "artifact", filename: "site.zip", value: "zip bytes" },
      ]),
    });
    const rollbackResponse = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/rollback`,
      headers: { "content-type": "application/json" },
      payload: { deploymentId: DEPLOYMENT_ID },
    });
    const deleteResponse = await app.inject({
      method: "DELETE",
      url: `/api/sites/${SITE_ID}`,
    });

    expect(publishResponse.statusCode).toBe(201);
    expect(rollbackResponse.statusCode).toBe(200);
    expect(deleteResponse.statusCode).toBe(204);
    expect(deleteResponse.body).toBe("");
    expect(services.publishingService.publishDeployment).toHaveBeenCalledWith(
      SITE_ID,
      expect.objectContaining({ filename: "site.zip" }),
    );
    expect(services.publishingService.rollback).toHaveBeenCalledWith(
      SITE_ID,
      DEPLOYMENT_ID,
    );
    expect(services.publishingService.deleteSite).toHaveBeenCalledWith(SITE_ID);
    await app.close();
  });

  it.each([
    [new SlugConflictDomainError("review"), 409, "SLUG_CONFLICT"],
    [new SiteNotFoundError(SITE_ID), 404, "SITE_NOT_FOUND"],
    [new DeploymentNotFoundError(SITE_ID, DEPLOYMENT_ID), 404, "DEPLOYMENT_NOT_FOUND"],
    [new LimitExceededError("too large"), 413, "LIMIT_EXCEEDED"],
    [new InvalidArtifactError("bad archive"), 422, "INVALID_ARTIFACT"],
  ] as const)("maps %s to its HTTP contract", async (domainError, status, code) => {
    const services = createServices();
    services.publishingService.rollback.mockRejectedValueOnce(domainError);
    const app = await createApp(services);

    const response = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/rollback`,
      payload: { deploymentId: DEPLOYMENT_ID },
    });

    expect(response.statusCode).toBe(status);
    expect(response.json().error.code).toBe(code);
    await app.close();
  });

  it("preserves limit details in the HTTP response", async () => {
    const services = createServices();
    services.publishingService.rollback.mockRejectedValueOnce(
      new LimitExceededError("Archive exceeds the entry count limit of 1", {
        limit: "archiveEntries",
        maximum: 1,
      }),
    );
    const app = await createApp(services);

    const response = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/rollback`,
      payload: { deploymentId: DEPLOYMENT_ID },
    });

    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({
      error: {
        code: "LIMIT_EXCEEDED",
        message: "Archive exceeds the entry count limit of 1",
        details: { limit: "archiveEntries", maximum: 1 },
      },
    });
    await app.close();
  });

  it("rejects malformed UUIDs and JSON bodies as invalid input", async () => {
    const app = await createApp();

    const invalidPath = await app.inject({ method: "GET", url: "/api/sites/not-a-uuid" });
    const invalidBody = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/rollback`,
      payload: { deploymentId: "not-a-uuid" },
    });
    const malformedJson = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/rollback`,
      headers: { "content-type": "application/json" },
      payload: "{",
    });

    expect(invalidPath.statusCode).toBe(400);
    expect(invalidPath.json().error.code).toBe("INVALID_INPUT");
    expect(invalidBody.statusCode).toBe(400);
    expect(invalidBody.json().error.code).toBe("INVALID_INPUT");
    expect(malformedJson.statusCode).toBe(400);
    expect(malformedJson.json().error.code).toBe("INVALID_INPUT");
    await app.close();
  });

  it("does not expose unexpected errors or stack traces", async () => {
    const services = createServices();
    services.queryService.listSites.mockImplementationOnce(() => {
      throw new Error("/secret/database.sqlite");
    });
    const app = await createApp(services);

    const response = await app.inject({ method: "GET", url: "/api/sites" });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "INTERNAL_ERROR", message: "Internal server error" },
    });
    expect(response.body).not.toContain("/secret/database.sqlite");
    expect(response.body).not.toContain("stack");
    await app.close();
  });
});
