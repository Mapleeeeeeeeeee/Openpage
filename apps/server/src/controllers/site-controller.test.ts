import type { ReadStream } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request as createHttpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import {
  errorResponseSchema,
  type AuditAttemptInput,
  type SiteDetailResponse,
  type SiteListResponse,
} from "@static-html-publishing/contracts";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import {
  DeploymentNotFoundError,
  InvalidArtifactError,
  LimitExceededError,
  SiteExpiredError,
  SiteNotExpiredError,
  SiteNotFoundError,
  SlugConflictDomainError,
  StaleDeploymentError,
  SystemSiteImmutableError,
} from "../domain/errors.js";
import { DEFAULT_UPLOAD_POLICY } from "../storage/upload-policy.js";
import {
  registerSiteController,
  managementOperationForRequest,
  type SiteControllerOptions,
} from "./site-controller.js";
import { AsyncOperationContextStore } from "../observability/operation-context.js";
import { createRequestObserver } from "../observability/request-observer.js";
import { AuditAttemptObserver } from "../services/audit-attempt-observer.js";
import { StructuredAuditWriteObserver } from "../services/audit-attempt-observer.js";

const SITE_ID = "11111111-1111-4111-8111-111111111111";
const DEPLOYMENT_ID = "22222222-2222-4222-8222-222222222222";
const CREATED_AT = "2026-08-14T04:00:00.000Z";
const EXPIRES_AT = "2026-08-28T04:00:00.000Z";

const siteDetail: SiteDetailResponse = {
  id: SITE_ID,
  name: "Design review",
  slug: "design-review",
  isSystem: false,
  artifactUrl: "http://127.0.0.1:3001/s/design-review/",
  activeDeploymentId: DEPLOYMENT_ID,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  retention: { mode: "finite", days: 14 },
  lifecycle: {
    status: "active",
    lastActivityAt: CREATED_AT,
    expiresAt: EXPIRES_AT,
  },
  deployments: [
    {
      id: DEPLOYMENT_ID,
      versionNumber: 1,
      label: "Initial deployment",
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
    publishDeployment: vi.fn(async (_siteId, input) => {
      await consume(input.upload.stream);
      return siteDetail;
    }),
    rollback: vi.fn(async () => siteDetail),
    deleteSite: vi.fn(async () => undefined),
  } satisfies SiteControllerOptions["publishingService"];
  const queryService = {
    listSites: vi.fn((): SiteListResponse => ({ sites: [siteDetail] })),
    getSite: vi.fn(() => siteDetail),
    getSiteBySlug: vi.fn(() => siteDetail),
  } satisfies SiteControllerOptions["queryService"];
  const retentionService = {
    updatePolicy: vi.fn(async () => siteDetail),
    restore: vi.fn(async () => siteDetail),
  } satisfies SiteControllerOptions["retentionService"];

  return {
    publishingService,
    queryService,
    retentionService,
    auditQueryService: {
      list: vi.fn(() => ({ events: [], nextCursor: null })),
    },
    requestObserver: {
      register() {},
      noteError() {},
      writeFailure() {},
      contextFor() {
        return null;
      },
      observeArtifactBody() {},
      observeBadUrl() {},
    },
    auditAttemptObserver: { recordOnce() {} },
    healthCheck: vi.fn(),
    maxUploadBytes: DEFAULT_UPLOAD_POLICY.maxUploadBytes,
    ...overrides,
  } satisfies SiteControllerOptions;
}

async function createApp(options: SiteControllerOptions = createServices()) {
  const app = Fastify({ logger: false });
  const observer = createRequestObserver({
    logger: { write: () => undefined },
    contextStore: new AsyncOperationContextStore(),
    operationForRequest: managementOperationForRequest,
    roots: { appRoot: process.cwd() },
  });
  observer.register(app);
  await registerSiteController(app, { ...options, requestObserver: observer });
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
  it("records each controller-first mutation rejection once without starting a service", async () => {
    const recordOnce = vi.fn();
    const services = createServices({ auditAttemptObserver: { recordOnce } });
    const app = await createApp(services);

    const invalidCreate = await app.inject({
      method: "POST",
      url: "/api/sites",
      ...multipartPayload([]),
    });
    const invalidPublishParameter = await app.inject({
      method: "POST",
      url: "/api/sites/not-a-uuid/deployments",
      ...multipartPayload([
        {
          type: "file",
          name: "artifact",
          filename: "index.html",
          value: "<p>x</p>",
        },
      ]),
    });
    const invalidRetentionBody = await app.inject({
      method: "PATCH",
      url: `/api/sites/${SITE_ID}/retention`,
      headers: { "content-type": "application/json" },
      payload: { mode: "finite", days: 0 },
    });

    expect([
      invalidCreate.statusCode,
      invalidPublishParameter.statusCode,
      invalidRetentionBody.statusCode,
    ]).toEqual([400, 400, 400]);
    expect(recordOnce).toHaveBeenCalledTimes(3);
    expect(recordOnce.mock.calls.map((call) => call[1])).toEqual([
      expect.objectContaining({
        action: "site.created",
        resourceId: null,
        outcome: "rejected",
        errorCode: "INVALID_INPUT",
      }),
      expect.objectContaining({
        action: "deployment.published",
        resourceId: null,
        outcome: "rejected",
        errorCode: "INVALID_INPUT",
      }),
      expect.objectContaining({
        action: "retention.changed",
        resourceId: SITE_ID,
        outcome: "rejected",
        errorCode: "INVALID_INPUT",
      }),
    ]);
    expect(services.publishingService.createSite).not.toHaveBeenCalled();
    expect(services.publishingService.publishDeployment).not.toHaveBeenCalled();
    expect(services.retentionService.updatePolicy).not.toHaveBeenCalled();
    await app.close();
  });

  it("preserves a controller rejection when best-effort Audit persistence fails", async () => {
    const events: unknown[] = [];
    const writeObserver = new StructuredAuditWriteObserver(
      { write: (event) => events.push(event) },
      { appRoot: process.cwd() },
    );
    const failingWriter = {
      insertAttempt(input: AuditAttemptInput) {
        const error = Object.assign(new Error("audit unavailable"), {
          code: "SQLITE_BUSY",
        });
        writeObserver.auditWriteFailed({ audit: input, error });
        throw error;
      },
    };
    const app = await createApp(
      createServices({
        auditAttemptObserver: new AuditAttemptObserver(failingWriter),
      }),
    );

    const response = await app.inject({
      method: "PATCH",
      url: `/api/sites/${SITE_ID}/retention`,
      headers: { "content-type": "application/json" },
      payload: { mode: "finite", days: 0 },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: {
        code: "INVALID_INPUT",
        message: "Request input is invalid",
        details: {},
      },
    });
    expect(events).toEqual([
      expect.objectContaining({
        component: "audit",
        event: "audit.write.failed",
        errorCode: "INVALID_INPUT",
      }),
    ]);
    await app.close();
  });

  it("does not write a controller Audit after a mutation service has started", async () => {
    const recordOnce = vi.fn();
    const services = createServices({
      auditAttemptObserver: { recordOnce },
      publishingService: {
        ...createServices().publishingService,
        rollback: vi.fn(async () => {
          throw new SystemSiteImmutableError(SITE_ID);
        }),
      },
    });
    const app = await createApp(services);

    const response = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/rollback`,
      headers: { "content-type": "application/json" },
      payload: { deploymentId: DEPLOYMENT_ID },
    });

    expect(response.statusCode).toBe(409);
    expect(recordOnce).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns a server-owned request ID on successful and rejected responses", async () => {
    const app = await createApp();
    const success = await app.inject({
      method: "GET",
      url: "/api/sites",
      headers: { "x-request-id": "client-controlled" },
    });
    const rejected = await app.inject({
      method: "GET",
      url: "/api/sites/not-a-uuid",
    });

    expect(success.headers["x-request-id"]).toMatch(/^req-[0-9a-z]+$/u);
    expect(success.headers["x-request-id"]).not.toBe("client-controlled");
    expect(rejected.headers["x-request-id"]).toMatch(/^req-[0-9a-z]+$/u);
    expect(rejected.headers["x-request-id"]).not.toBe(
      success.headers["x-request-id"],
    );
    await app.close();
  });

  it("leaves non-management route errors to Fastify's parent error boundary", async () => {
    const app = Fastify({ logger: false });
    await registerSiteController(app, createServices());
    app.get("/frontend-boom", async () => {
      throw new Error("frontend route failed");
    });
    await app.ready();

    const response = await app.inject({
      method: "GET",
      url: "/frontend-boom",
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({
      statusCode: 500,
      error: "Internal Server Error",
    });
    expect(response.body).not.toContain(
      "Management route is missing its operation ID",
    );
    expect(response.json()).not.toHaveProperty("error.code");
    await app.close();
  });

  it("leaves unknown routes on Fastify's standard not-found boundary", async () => {
    const app = await createApp();

    const response = await app.inject({
      method: "GET",
      url: "/api/not-a-management-route",
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      statusCode: 404,
      error: "Not Found",
    });
    expect(response.body).not.toContain(
      "Management route is missing its operation ID",
    );
    expect(response.json()).not.toHaveProperty("error.code");
    await app.close();
  });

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
      error: {
        code: "INTERNAL_ERROR",
        message: "Service unavailable",
        details: {},
      },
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
          retention: { mode: "finite", days: 14 },
          lifecycle: {
            status: "active",
            lastActivityAt: CREATED_AT,
            expiresAt: EXPIRES_AT,
          },
        },
      ],
    });
    expect(detailResponse.statusCode).toBe(200);
    expect(detailResponse.json()).toEqual(siteDetail);
    await app.close();
  });

  it("parses an Audit page query and rejects cursor-filter mixing before service work", async () => {
    const listAudit = vi.fn(() => ({ events: [], nextCursor: null }));
    const app = await createApp(
      createServices({ auditQueryService: { list: listAudit } }),
    );
    const first = await app.inject({
      method: "GET",
      url: `/api/audit/events?since=123&action=site.deleted&resource=${SITE_ID}&outcome=failed&limit=500`,
    });

    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ events: [], nextCursor: null });
    expect(listAudit).toHaveBeenCalledWith({
      since: 123,
      action: "site.deleted",
      resource: SITE_ID,
      outcome: "failed",
      limit: 500,
    });

    const invalid = await app.inject({
      method: "GET",
      url: `/api/audit/events?cursor=opaque&resource=${SITE_ID}`,
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: { code: "INVALID_INPUT" } });
    expect(listAudit).toHaveBeenCalledOnce();
    await app.close();
  });

  it.each([
    { policy: { mode: "finite", days: 1 }, name: "one day" },
    { policy: { mode: "finite", days: 365 }, name: "365 days" },
    { policy: { mode: "forever" }, name: "forever" },
  ] as const)("updates retention to $name", async ({ policy }) => {
    const services = createServices();
    const app = await createApp(services);

    const response = await app.inject({
      method: "PATCH",
      url: `/api/sites/${SITE_ID}/retention`,
      headers: { "content-type": "application/json; charset=utf-8" },
      payload: policy,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(siteDetail);
    expect(services.retentionService.updatePolicy).toHaveBeenCalledWith(
      SITE_ID,
      policy,
    );
    await app.close();
  });

  it.each([
    { name: "zero days", payload: { mode: "finite", days: 0 } },
    { name: "more than 365 days", payload: { mode: "finite", days: 366 } },
    { name: "fractional days", payload: { mode: "finite", days: 1.5 } },
    {
      name: "an extra property",
      payload: { mode: "finite", days: 14, extra: true },
    },
    { name: "days on forever", payload: { mode: "forever", days: 14 } },
  ])("rejects retention with $name", async ({ payload }) => {
    const services = createServices();
    const app = await createApp(services);

    const response = await app.inject({
      method: "PATCH",
      url: `/api/sites/${SITE_ID}/retention`,
      headers: { "content-type": "application/json" },
      payload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: {
        code: "INVALID_INPUT",
        message: "Request input is invalid",
        details: {},
      },
    });
    expect(services.retentionService.updatePolicy).not.toHaveBeenCalled();
    await app.close();
  });

  it.each([
    {
      name: "malformed JSON",
      request: {
        headers: { "content-type": "application/json" },
        payload: "{",
      },
    },
    {
      name: "missing JSON content type",
      request: { payload: JSON.stringify({ mode: "forever" }) },
    },
  ])("rejects retention with $name", async ({ request }) => {
    const services = createServices();
    const app = await createApp(services);

    const response = await app.inject({
      method: "PATCH",
      url: `/api/sites/${SITE_ID}/retention`,
      ...request,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: {
        code: "INVALID_INPUT",
        message: "Request input is invalid",
        details: {},
      },
    });
    expect(services.retentionService.updatePolicy).not.toHaveBeenCalled();
    await app.close();
  });

  it("restores an expired site without accepting a request body", async () => {
    const services = createServices();
    const app = await createApp(services);

    const response = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/restore`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(siteDetail);
    expect(services.retentionService.restore).toHaveBeenCalledWith(SITE_ID);

    const bodyResponse = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/restore`,
      headers: { "content-type": "application/json" },
      payload: {},
    });
    expect(bodyResponse.statusCode).toBe(400);
    expect(bodyResponse.json()).toEqual({
      error: {
        code: "INVALID_INPUT",
        message: "Restore request must not include a body",
        details: {},
      },
    });
    expect(services.retentionService.restore).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it.each([
    {
      error: new SiteNotFoundError(SITE_ID),
      status: 404,
      expected: {
        code: "SITE_NOT_FOUND",
        message: `Site '${SITE_ID}' was not found`,
      },
    },
    {
      error: new SiteNotExpiredError(SITE_ID),
      status: 409,
      expected: {
        code: "SITE_NOT_EXPIRED",
        message: `Site '${SITE_ID}' is not expired`,
      },
    },
    {
      error: new SystemSiteImmutableError(SITE_ID),
      status: 409,
      expected: {
        code: "SYSTEM_SITE_IMMUTABLE",
        message: `System site '${SITE_ID}' cannot be changed`,
      },
    },
  ])(
    "maps restore domain result $expected.code to its exact HTTP response",
    async ({ error, status, expected }) => {
      const services = createServices();
      services.retentionService.restore.mockRejectedValueOnce(error);
      const app = await createApp(services);

      const response = await app.inject({
        method: "POST",
        url: `/api/sites/${SITE_ID}/restore`,
      });

      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({
        error: { ...expected, details: { siteId: SITE_ID } },
      });
      await app.close();
    },
  );

  it.each([
    {
      error: new SiteNotFoundError(SITE_ID),
      status: 404,
      code: "SITE_NOT_FOUND",
    },
    {
      error: new SiteExpiredError(SITE_ID),
      status: 409,
      code: "SITE_EXPIRED",
    },
    {
      error: new SystemSiteImmutableError(SITE_ID),
      status: 409,
      code: "SYSTEM_SITE_IMMUTABLE",
    },
  ] as const)(
    "maps retention $code to its HTTP contract",
    async ({ error, status, code }) => {
      const services = createServices();
      services.retentionService.updatePolicy.mockRejectedValueOnce(error);
      const app = await createApp(services);

      const response = await app.inject({
        method: "PATCH",
        url: `/api/sites/${SITE_ID}/retention`,
        headers: { "content-type": "application/json" },
        payload: { mode: "forever" },
      });

      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({
        error: {
          code,
          message: error.message,
          details: { siteId: SITE_ID },
        },
      });
      await app.close();
    },
  );

  it("streams a valid create multipart request into the publishing service", async () => {
    const services = createServices();
    const app = await createApp(services);
    const multipart = multipartPayload([
      { type: "field", name: "name", value: " Design review " },
      { type: "field", name: "slug", value: "design-review" },
      { type: "field", name: "label", value: " First release " },
      { type: "field", name: "retentionDays", value: "30" },
      {
        type: "file",
        name: "artifact",
        filename: "index.html",
        value: "<h1>Hello</h1>",
      },
    ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/sites",
      ...multipart,
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual(siteDetail);
    expect(services.publishingService.createSite).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Design review",
        slug: "design-review",
        label: "First release",
        retention: { mode: "finite", days: 30 },
      }),
    );
    await app.close();
  });

  it("creates a fire-and-forget site when artifact is the only multipart part", async () => {
    const services = createServices();
    const app = await createApp(services);

    const response = await app.inject({
      method: "POST",
      url: "/api/sites",
      ...multipartPayload([
        {
          type: "file",
          name: "artifact",
          filename: "index.html",
          value: "<h1>Generated</h1>",
        },
      ]),
    });

    expect(response.statusCode).toBe(201);
    expect(services.publishingService.createSite).toHaveBeenCalledWith({
      upload: expect.objectContaining({ filename: "index.html" }),
    });
    await app.close();
  });

  it("rejects terminal controls in new Site names and deployment labels", async () => {
    const services = createServices();
    const app = await createApp(services);

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/sites",
      ...multipartPayload([
        { type: "field", name: "name", value: "Report\u001b]8;;bad" },
        {
          type: "file",
          name: "artifact",
          filename: "index.html",
          value: "<h1>Report</h1>",
        },
      ]),
    });
    const publishResponse = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/deployments`,
      ...multipartPayload([
        {
          type: "field",
          name: "expectedActiveDeploymentId",
          value: DEPLOYMENT_ID,
        },
        { type: "field", name: "label", value: "release\u009b31m" },
        {
          type: "file",
          name: "artifact",
          filename: "index.html",
          value: "<h1>Updated</h1>",
        },
      ]),
    });

    for (const response of [createResponse, publishResponse]) {
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: {
          code: "INVALID_INPUT",
          message: "Request input is invalid",
          details: {},
        },
      });
    }
    expect(services.publishingService.createSite).not.toHaveBeenCalled();
    expect(services.publishingService.publishDeployment).not.toHaveBeenCalled();
    await app.close();
  });

  it.each([
    {
      name: "contradictory retention fields",
      parts: [
        { type: "field", name: "retentionDays", value: "30" },
        { type: "field", name: "forever", value: "true" },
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
        {
          type: "file",
          name: "artifact",
          filename: "second.html",
          value: "no",
        },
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
        {
          type: "file",
          name: "artifact",
          filename: "index.html",
          value: "12345",
        },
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
    const stagingDirectory = await mkdtemp(
      join(tmpdir(), "management-api-test-"),
    );
    const services = createServices({
      multipartStagingDirectory: stagingDirectory,
    });
    const app = await createApp(services);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/sites",
        ...multipartPayload([
          { type: "field", name: "name", value: "Review" },
          { type: "field", name: "slug", value: "review" },
          {
            type: "file",
            name: "artifact",
            filename: "index.html",
            value: "secret",
          },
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
    const stagingDirectory = await mkdtemp(
      join(tmpdir(), "management-api-test-"),
    );
    let stagedStream: ReadStream | undefined;
    const services = createServices();
    services.publishingService.createSite.mockImplementationOnce(
      async (input) => {
        stagedStream = input.upload.stream as ReadStream;
        throw new InvalidArtifactError("Unsupported upload filename");
      },
    );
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
          {
            type: "file",
            name: "artifact",
            filename: "notes.txt",
            value: "no",
          },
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
    const payload = Buffer.from(
      [
        `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\nReview\r\n`,
        `--${boundary}\r\nContent-Disposition: form-data; name="slug"\r\n\r\nreview\r\n`,
        `--${boundary}\r\nContent-Disposition: form-data; name="artifact"; filename="index.html"\r\nContent-Type: text/html\r\n\r\n<h1>cut off`,
      ].join(""),
    );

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
        details: {},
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
        {
          type: "field",
          name: "expectedActiveDeploymentId",
          value: DEPLOYMENT_ID,
        },
        { type: "field", name: "label", value: " Mobile fix " },
        {
          type: "file",
          name: "artifact",
          filename: "site.zip",
          value: "zip bytes",
        },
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
      {
        upload: expect.objectContaining({ filename: "site.zip" }),
        label: "Mobile fix",
        expectedActiveDeploymentId: DEPLOYMENT_ID,
        force: false,
      },
    );
    expect(services.publishingService.rollback).toHaveBeenCalledWith(
      SITE_ID,
      DEPLOYMENT_ID,
    );
    expect(services.publishingService.deleteSite).toHaveBeenCalledWith(SITE_ID);
    await app.close();
  });

  it("returns lifecycle conflicts from publish, rollback, and delete routes", async () => {
    const services = createServices();
    services.publishingService.publishDeployment.mockRejectedValueOnce(
      new SiteExpiredError(SITE_ID),
    );
    services.publishingService.rollback.mockRejectedValueOnce(
      new SiteExpiredError(SITE_ID),
    );
    services.publishingService.deleteSite.mockRejectedValueOnce(
      new SystemSiteImmutableError(SITE_ID),
    );
    const app = await createApp(services);

    const publishResponse = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/deployments`,
      ...multipartPayload([
        {
          type: "field",
          name: "expectedActiveDeploymentId",
          value: DEPLOYMENT_ID,
        },
        {
          type: "file",
          name: "artifact",
          filename: "site.zip",
          value: "zip bytes",
        },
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

    expect(publishResponse.statusCode).toBe(409);
    expect(publishResponse.json()).toEqual({
      error: {
        code: "SITE_EXPIRED",
        message: `Site '${SITE_ID}' is expired`,
        details: { siteId: SITE_ID },
      },
    });
    expect(rollbackResponse.statusCode).toBe(409);
    expect(rollbackResponse.json()).toEqual(publishResponse.json());
    expect(deleteResponse.statusCode).toBe(409);
    expect(deleteResponse.json()).toEqual({
      error: {
        code: "SYSTEM_SITE_IMMUTABLE",
        message: `System site '${SITE_ID}' cannot be changed`,
        details: { siteId: SITE_ID },
      },
    });
    await app.close();
  });

  it("returns stable stale-deployment details from the update route", async () => {
    const services = createServices();
    const actualDeploymentId = "33333333-3333-4333-8333-333333333333";
    services.publishingService.publishDeployment.mockRejectedValueOnce(
      new StaleDeploymentError(SITE_ID, DEPLOYMENT_ID, actualDeploymentId),
    );
    const app = await createApp(services);

    const response = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/deployments`,
      ...multipartPayload([
        {
          type: "field",
          name: "expectedActiveDeploymentId",
          value: DEPLOYMENT_ID,
        },
        {
          type: "file",
          name: "artifact",
          filename: "site.zip",
          value: "zip bytes",
        },
      ]),
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: "STALE_DEPLOYMENT",
        message: `Site '${SITE_ID}' has changed since the deployment started`,
        details: {
          expectedActiveDeploymentId: DEPLOYMENT_ID,
          actualActiveDeploymentId: actualDeploymentId,
        },
      },
    });
    await app.close();
  });

  it("resolves an expired-capable management detail by slug", async () => {
    const services = createServices();
    const app = await createApp(services);

    const response = await app.inject({
      method: "GET",
      url: "/api/sites/by-slug/design-review",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(siteDetail);
    expect(services.queryService.getSiteBySlug).toHaveBeenCalledWith(
      "design-review",
    );
    await app.close();
  });

  it.each([
    [new SiteNotFoundError(SITE_ID), 404, "SITE_NOT_FOUND"],
    [
      new DeploymentNotFoundError(SITE_ID, DEPLOYMENT_ID),
      404,
      "DEPLOYMENT_NOT_FOUND",
    ],
  ] as const)(
    "maps %s to its HTTP contract",
    async (domainError, status, code) => {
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
    },
  );

  it.each([
    new SlugConflictDomainError("review"),
    new LimitExceededError("too large"),
    new InvalidArtifactError("bad archive"),
  ])(
    "does not expose undocumented %s from the rollback contract",
    async (domainError) => {
      const services = createServices();
      services.publishingService.rollback.mockRejectedValueOnce(domainError);
      const app = await createApp(services);

      const response = await app.inject({
        method: "POST",
        url: `/api/sites/${SITE_ID}/rollback`,
        payload: { deploymentId: DEPLOYMENT_ID },
      });

      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        error: {
          code: "INTERNAL_ERROR",
          message: "Internal server error",
          details: {},
        },
      });
      await app.close();
    },
  );

  it("preserves limit details in an upload route response", async () => {
    const services = createServices();
    services.publishingService.publishDeployment.mockRejectedValueOnce(
      new LimitExceededError("Archive exceeds the entry count limit of 1", {
        limit: "archiveEntries",
        maximum: 1,
      }),
    );
    const app = await createApp(services);

    const response = await app.inject({
      method: "POST",
      url: `/api/sites/${SITE_ID}/deployments`,
      ...multipartPayload([
        {
          type: "field",
          name: "expectedActiveDeploymentId",
          value: DEPLOYMENT_ID,
        },
        {
          type: "file",
          name: "artifact",
          filename: "site.zip",
          value: "zip bytes",
        },
      ]),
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

    const invalidPath = await app.inject({
      method: "GET",
      url: "/api/sites/not-a-uuid",
    });
    const invalidDeploymentPath = await app.inject({
      method: "POST",
      url: "/api/sites/not-a-uuid/deployments",
    });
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
    const invalidRetentionPath = await app.inject({
      method: "PATCH",
      url: "/api/sites/not-a-uuid/retention",
      headers: { "content-type": "application/json" },
      payload: { mode: "forever" },
    });
    const invalidRestorePath = await app.inject({
      method: "POST",
      url: "/api/sites/not-a-uuid/restore",
    });
    const invalidDeletePath = await app.inject({
      method: "DELETE",
      url: "/api/sites/not-a-uuid",
    });

    const expectedInvalidInput = {
      error: {
        code: "INVALID_INPUT",
        message: "Request input is invalid",
        details: {},
      },
    };
    for (const response of [
      invalidPath,
      invalidDeploymentPath,
      invalidBody,
      malformedJson,
      invalidRetentionPath,
      invalidRestorePath,
      invalidDeletePath,
    ]) {
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual(expectedInvalidInput);
    }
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
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
        details: {},
      },
    });
    expect(response.body).not.toContain("/secret/database.sqlite");
    expect(response.body).not.toContain("stack");
    await app.close();
  });

  it("turns a non-canonical service response into the route's internal error", async () => {
    const services = createServices();
    services.queryService.getSite.mockReturnValueOnce({
      ...siteDetail,
      artifactUrl: "file:///s/design-review/",
    });
    const app = await createApp(services);

    const response = await app.inject({
      method: "GET",
      url: `/api/sites/${SITE_ID}`,
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
        details: {},
      },
    });
    expect(response.body).not.toContain("file:");
    await app.close();
  });
});
