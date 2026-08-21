import { afterEach, describe, expect, it, vi } from "vitest";

import type { SiteDetailResponse } from "@static-html-publishing/contracts";

import { AnonymousCredentialProvider } from "./credential-provider.js";
import { parseSiteTarget } from "../targets/site-target.js";
import {
  ARTIFACT_UPLOAD_TIMEOUT_MS,
  MANAGEMENT_REQUEST_TIMEOUT_MS,
} from "./request-timeout.js";
import {
  PageApiClient,
  type FetchTransport,
  type PageApi,
} from "./page-api.js";

const SITE_ID = "550e8400-e29b-41d4-a716-446655440000";
const FIRST_DEPLOYMENT_ID = "550e8400-e29b-41d4-a716-446655440001";
const SECOND_DEPLOYMENT_ID = "550e8400-e29b-41d4-a716-446655440002";
const API_URL = "https://api.example";

type AbortPolicyCase = {
  name: string;
  policy: "return-on-abort" | "wait-for-operation";
  request(client: PageApi): Promise<unknown>;
};

const abortPolicyCasesByOperation = {
  listSites: [
    {
      name: "list Sites",
      policy: "return-on-abort",
      request: (client) => client.listSites(),
    },
  ],
  listAuditEvents: [
    {
      name: "list Audit events",
      policy: "return-on-abort",
      request: (client) =>
        client.listAuditEvents({
          since: null,
          action: null,
          resourceId: null,
          outcome: null,
          limit: 100,
          cursor: null,
        }),
    },
  ],
  createSite: [
    {
      name: "create a Site with an Artifact",
      policy: "wait-for-operation",
      request: (client) =>
        client.createSite({ artifact: new File(["html"], "index.html") }),
    },
  ],
  resolveSite: [
    {
      name: "get a Site by ID",
      policy: "return-on-abort",
      request: (client) =>
        client.resolveSite({ kind: "site-id", siteId: SITE_ID }),
    },
    {
      name: "get a Site by slug",
      policy: "return-on-abort",
      request: (client) =>
        client.resolveSite(parseSiteTarget("https://pages.example/s/report/")),
    },
  ],
  createDeployment: [
    {
      name: "create a Deployment with an Artifact",
      policy: "wait-for-operation",
      request: (client) =>
        client.createDeployment(SITE_ID, {
          artifact: new File(["html"], "index.html"),
          expectedActiveDeploymentId: FIRST_DEPLOYMENT_ID,
          force: false,
        }),
    },
  ],
  rollback: [
    {
      name: "roll back a Site",
      policy: "return-on-abort",
      request: (client) => client.rollback(SITE_ID, FIRST_DEPLOYMENT_ID),
    },
  ],
  updateRetention: [
    {
      name: "update Site retention",
      policy: "return-on-abort",
      request: (client) =>
        client.updateRetention(SITE_ID, { mode: "finite", days: 30 }),
    },
  ],
  restore: [
    {
      name: "restore a Site",
      policy: "return-on-abort",
      request: (client) => client.restore(SITE_ID),
    },
  ],
  deleteSite: [
    {
      name: "delete a Site",
      policy: "return-on-abort",
      request: (client) => client.deleteSite(SITE_ID),
    },
  ],
} satisfies Record<
  keyof PageApi,
  readonly [AbortPolicyCase, ...AbortPolicyCase[]]
>;

const abortPolicyCases = Object.values(abortPolicyCasesByOperation).flat();
const ordinaryRequestCases = abortPolicyCases.filter(
  (testCase) => testCase.policy === "return-on-abort",
);
const uploadRequestCases = abortPolicyCases.filter(
  (testCase) => testCase.policy === "wait-for-operation",
);

describe("PageApiClient", () => {
  afterEach(() => vi.useRealTimers());

  it("uses generated paths and canonical wire bodies for every operation", async () => {
    const responses = [
      jsonResponse({ sites: [summary()] }),
      jsonResponse(detail(), 201),
      jsonResponse(detail()),
      jsonResponse(detail()),
      jsonResponse(detail({ activeDeploymentId: SECOND_DEPLOYMENT_ID }), 201),
      jsonResponse(detail()),
      jsonResponse(detail()),
      jsonResponse(detail()),
      new Response(null, {
        status: 204,
        headers: { "x-request-id": "request-id" },
      }),
    ];
    const fetchTransport = vi.fn<FetchTransport>(async () => {
      const response = responses.shift();
      if (response === undefined) {
        throw new Error("Unexpected request");
      }
      return response;
    });
    const credentialProvider = {
      async getCredential() {
        return { scheme: "Bearer" as const, token: "secret-token" };
      },
    };
    const client = new PageApiClient({
      apiUrl: `${API_URL}/`,
      credentialProvider,
      signal: new AbortController().signal,
      fetchTransport,
    });
    const artifact = new File(["<h1>Report</h1>"], "report.html", {
      type: "text/html",
    });

    await client.listSites();
    await client.createSite({
      artifact,
      name: "Report",
      label: "First",
      retention: { mode: "finite", days: 30 },
    });
    await client.resolveSite({ kind: "site-id", siteId: SITE_ID });
    await client.resolveSite(
      parseSiteTarget("https://pages.example/s/report/"),
    );
    await client.createDeployment(SITE_ID, {
      artifact,
      expectedActiveDeploymentId: FIRST_DEPLOYMENT_ID,
      label: "Fix",
      force: true,
    });
    await client.rollback(SITE_ID, FIRST_DEPLOYMENT_ID);
    await client.updateRetention(SITE_ID, { mode: "forever" });
    await client.restore(SITE_ID);
    await client.deleteSite(SITE_ID);

    expect(
      fetchTransport.mock.calls.map(([url, init]) => [url, init?.method]),
    ).toEqual([
      [`${API_URL}/api/sites`, "GET"],
      [`${API_URL}/api/sites`, "POST"],
      [`${API_URL}/api/sites/${SITE_ID}`, "GET"],
      [`${API_URL}/api/sites/by-slug/report`, "GET"],
      [`${API_URL}/api/sites/${SITE_ID}/deployments`, "POST"],
      [`${API_URL}/api/sites/${SITE_ID}/rollback`, "POST"],
      [`${API_URL}/api/sites/${SITE_ID}/retention`, "PATCH"],
      [`${API_URL}/api/sites/${SITE_ID}/restore`, "POST"],
      [`${API_URL}/api/sites/${SITE_ID}`, "DELETE"],
    ]);
    for (const [, init] of fetchTransport.mock.calls) {
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer secret-token",
      );
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }

    const createBody = fetchTransport.mock.calls[1]?.[1]?.body as FormData;
    expect((createBody.get("artifact") as File).name).toBe("report.html");
    expect(createBody.get("name")).toBe("Report");
    expect(createBody.get("label")).toBe("First");
    expect(createBody.get("retentionDays")).toBe("30");
    expect(createBody.has("forever")).toBe(false);
    expect(
      new Headers(fetchTransport.mock.calls[1]?.[1]?.headers).has(
        "content-type",
      ),
    ).toBe(false);

    const deployBody = fetchTransport.mock.calls[4]?.[1]?.body as FormData;
    expect((deployBody.get("artifact") as File).name).toBe("report.html");
    expect(deployBody.get("expectedActiveDeploymentId")).toBe(
      FIRST_DEPLOYMENT_ID,
    );
    expect(deployBody.get("label")).toBe("Fix");
    expect(deployBody.get("force")).toBe("true");
    expect(
      new Headers(fetchTransport.mock.calls[4]?.[1]?.headers).has(
        "content-type",
      ),
    ).toBe(false);
    expect(fetchTransport.mock.calls[5]?.[1]?.body).toBe(
      JSON.stringify({ deploymentId: FIRST_DEPLOYMENT_ID }),
    );
    expect(fetchTransport.mock.calls[6]?.[1]?.body).toBe(
      JSON.stringify({ mode: "forever" }),
    );
  });

  it("sends one opaque audit cursor without replaying first-page filters", async () => {
    const fetchTransport = vi.fn<FetchTransport>(async () =>
      jsonResponse({ events: [], nextCursor: null }),
    );
    const client = clientFor(fetchTransport);

    await client.listAuditEvents({
      since: null,
      action: null,
      resourceId: null,
      outcome: null,
      limit: 25,
      cursor: "opaque+/= cursor",
    });

    expect(fetchTransport).toHaveBeenCalledOnce();
    expect(fetchTransport.mock.calls[0]?.[0]).toBe(
      `${API_URL}/api/audit/events?cursor=opaque%2B%2F%3D+cursor&limit=25`,
    );
  });

  it("encodes every first-page Audit filter and omits absent filters", async () => {
    const fetchTransport = vi.fn<FetchTransport>(async () =>
      jsonResponse({ events: [], nextCursor: null }),
    );
    const client = clientFor(fetchTransport);

    await client.listAuditEvents({
      since: 123,
      action: "site.deleted",
      resourceId: SITE_ID,
      outcome: "failed",
      limit: 500,
      cursor: null,
    });
    await client.listAuditEvents({
      since: null,
      action: null,
      resourceId: null,
      outcome: null,
      limit: 100,
      cursor: null,
    });

    expect(fetchTransport.mock.calls.map(([url]) => url)).toEqual([
      `${API_URL}/api/audit/events?since=123&action=site.deleted&resource=${SITE_ID}&outcome=failed&limit=500`,
      `${API_URL}/api/audit/events?limit=100`,
    ]);
  });

  it("preserves cleanup-pending 503 details and classifies it as server exit 7", async () => {
    const fetchTransport = vi.fn<FetchTransport>(async () =>
      jsonResponse(
        {
          error: {
            code: "AUDIT_QUERY_TEMPORARILY_UNAVAILABLE",
            message: "Audit history is temporarily unavailable",
            details: { retryAfterMs: 12_345 },
          },
        },
        503,
      ),
    );
    const client = clientFor(fetchTransport);

    await expect(
      client.listAuditEvents({
        since: null,
        action: null,
        resourceId: null,
        outcome: null,
        limit: 100,
        cursor: null,
      }),
    ).rejects.toMatchObject({
      code: "AUDIT_QUERY_TEMPORARILY_UNAVAILABLE",
      details: { retryAfterMs: 12_345 },
      exitCode: 7,
      requestId: "request-id",
    });
    expect(fetchTransport).toHaveBeenCalledOnce();
  });

  it("omits optional multipart fields and credentials", async () => {
    const fetchTransport = vi
      .fn<FetchTransport>()
      .mockResolvedValue(jsonResponse(detail(), 201));
    const client = clientFor(fetchTransport);

    await client.createSite({
      artifact: new File(["html"], "index.html"),
      retention: { mode: "forever" },
    });

    const init = fetchTransport.mock.calls[0]?.[1];
    const form = init?.body as FormData;
    expect(form.get("forever")).toBe("true");
    expect(form.has("retentionDays")).toBe(false);
    expect(form.has("name")).toBe(false);
    expect(form.has("label")).toBe(false);
    expect(init?.headers).toBeUndefined();
  });

  it.each([
    [404, "SITE_NOT_FOUND", 3, "resolve"],
    [409, "STALE_DEPLOYMENT", 4, "deploy"],
    [409, "SITE_EXPIRED", 7, "deploy"],
  ] as const)(
    "maps HTTP %i %s to exit %i and preserves details",
    async (status, code, exitCode, operation) => {
      const client = clientFor(
        vi.fn<FetchTransport>().mockResolvedValue(
          jsonResponse(
            {
              error: {
                code,
                message: "Rejected",
                details: { siteId: SITE_ID },
              },
            },
            status,
          ),
        ),
      );

      const request =
        operation === "resolve"
          ? client.resolveSite({ kind: "site-id", siteId: SITE_ID })
          : client.createDeployment(SITE_ID, {
              artifact: new File(["html"], "index.html"),
              expectedActiveDeploymentId: FIRST_DEPLOYMENT_ID,
              force: false,
            });
      await expect(request).rejects.toMatchObject({
        exitCode,
        code,
        message: "Rejected",
        details: { siteId: SITE_ID },
      });
    },
  );

  it.each([
    [500, "INTERNAL_ERROR", (client: PageApiClient) => client.listSites()],
    [
      409,
      "SLUG_CONFLICT",
      (client: PageApiClient) =>
        client.createSite({
          artifact: new File(["html"], "index.html"),
        }),
    ],
    [
      404,
      "SITE_NOT_FOUND",
      (client: PageApiClient) =>
        client.resolveSite({ kind: "site-id" as const, siteId: SITE_ID }),
    ],
    [
      404,
      "SITE_NOT_FOUND",
      (client: PageApiClient) =>
        client.resolveSite(parseSiteTarget("https://pages.example/s/report/")),
    ],
    [
      409,
      "STALE_DEPLOYMENT",
      (client: PageApiClient) =>
        client.createDeployment(SITE_ID, {
          artifact: new File(["html"], "index.html"),
          expectedActiveDeploymentId: FIRST_DEPLOYMENT_ID,
          force: false,
        }),
    ],
    [
      404,
      "DEPLOYMENT_NOT_FOUND",
      (client: PageApiClient) => client.rollback(SITE_ID, FIRST_DEPLOYMENT_ID),
    ],
    [
      409,
      "SITE_EXPIRED",
      (client: PageApiClient) =>
        client.updateRetention(SITE_ID, { mode: "finite", days: 30 }),
    ],
    [
      409,
      "SITE_NOT_EXPIRED",
      (client: PageApiClient) => client.restore(SITE_ID),
    ],
    [
      409,
      "SYSTEM_SITE_IMMUTABLE",
      (client: PageApiClient) => client.deleteSite(SITE_ID),
    ],
  ] as const)(
    "accepts declared HTTP %i %s for its operation",
    async (status, code, request) => {
      const client = clientFor(
        vi
          .fn<FetchTransport>()
          .mockResolvedValue(
            jsonResponse(
              { error: { code, message: "Rejected", details: {} } },
              status,
            ),
          ),
      );

      await expect(request(client)).rejects.toMatchObject({
        code,
        exitCode: status === 404 ? 3 : code === "STALE_DEPLOYMENT" ? 4 : 7,
      });
    },
  );

  it.each([
    [
      "invalid JSON",
      new Response("not json", {
        status: 200,
        headers: { "x-request-id": "request-id" },
      }),
    ],
    ["invalid success", jsonResponse({ id: "not-a-uuid" })],
    [
      "missing error details",
      jsonResponse(
        { error: { code: "SITE_NOT_FOUND", message: "Missing" } },
        404,
      ),
    ],
    ["undocumented status", jsonResponse(detail(), 202)],
  ])("rejects %s as a malformed response", async (_name, response) => {
    const client = clientFor(
      vi.fn<FetchTransport>().mockResolvedValue(response),
    );
    await expect(
      client.resolveSite({ kind: "site-id", siteId: SITE_ID }),
    ).rejects.toMatchObject({
      exitCode: 7,
      code: "MALFORMED_RESPONSE",
      details: { status: response.status },
      requestId: "request-id",
    });
  });

  it.each([
    ["missing", undefined],
    ["empty", "   "],
    ["non-visible ASCII", "request id"],
    ["over 128 bytes", "r".repeat(129)],
  ])("rejects a %s X-Request-Id response header", async (_name, requestId) => {
    const headers = new Headers({ "content-type": "application/json" });
    if (requestId !== undefined) headers.set("x-request-id", requestId);
    const client = clientFor(
      vi
        .fn<FetchTransport>()
        .mockResolvedValue(
          new Response(JSON.stringify(detail()), { status: 200, headers }),
        ),
    );
    await expect(
      client.resolveSite({ kind: "site-id", siteId: SITE_ID }),
    ).rejects.toMatchObject({
      code: "MALFORMED_RESPONSE",
      exitCode: 7,
      requestId: null,
    });
  });

  it("rejects an Artifact URL whose canonical response uses another origin", async () => {
    const client = clientFor(
      vi.fn<FetchTransport>().mockResolvedValue(jsonResponse(detail())),
    );

    await expect(
      client.resolveSite(
        parseSiteTarget("http://old-tunnel.example/s/report/"),
      ),
    ).rejects.toMatchObject({
      code: "INVALID_SITE_TARGET",
      exitCode: 2,
    });
  });

  it("resolves an encoded current URL by its normalized slug and origin", async () => {
    const response = detail({
      slug: "my-site",
      artifactUrl: "https://pages.example/s/my-site/",
    });
    const client = clientFor(
      vi.fn<FetchTransport>().mockResolvedValue(jsonResponse(response)),
    );

    await expect(
      client.resolveSite(
        parseSiteTarget("HTTPS://PAGES.EXAMPLE:443/s/my%2Dsite/"),
      ),
    ).resolves.toEqual({ data: response, requestId: "request-id" });
  });

  it("rejects a canonical response whose slug differs from the target", async () => {
    const client = clientFor(
      vi
        .fn<FetchTransport>()
        .mockResolvedValue(jsonResponse(detail({ slug: "other" }))),
    );

    await expect(
      client.resolveSite(parseSiteTarget("https://pages.example/s/report/")),
    ).rejects.toMatchObject({
      exitCode: 7,
      code: "MALFORMED_RESPONSE",
    });
  });

  it.each([
    "https://other.example/s/report/",
    "http://pages.example/s/report/",
  ])(
    "rejects a canonical response origin mismatch: %s",
    async (artifactUrl) => {
      const response = detail({ artifactUrl });
      const client = clientFor(
        vi.fn<FetchTransport>().mockResolvedValue(jsonResponse(response)),
      );

      await expect(
        client.resolveSite(parseSiteTarget("https://pages.example/s/report/")),
      ).rejects.toMatchObject({
        code: "INVALID_SITE_TARGET",
        exitCode: 2,
      });
    },
  );

  it("rejects a UUID lookup whose response identifies another Site", async () => {
    const client = clientFor(
      vi
        .fn<FetchTransport>()
        .mockResolvedValue(
          jsonResponse(detail({ id: "550e8400-e29b-41d4-a716-446655440099" })),
        ),
    );

    await expect(
      client.resolveSite({ kind: "site-id", siteId: SITE_ID }),
    ).rejects.toMatchObject({
      exitCode: 7,
      code: "MALFORMED_RESPONSE",
    });
  });

  it.each([
    [
      "getSite 404 cannot claim STALE_DEPLOYMENT",
      404,
      "STALE_DEPLOYMENT",
      (client: PageApiClient) =>
        client.resolveSite({ kind: "site-id" as const, siteId: SITE_ID }),
    ],
    [
      "createDeployment 409 cannot claim SITE_NOT_FOUND",
      409,
      "SITE_NOT_FOUND",
      (client: PageApiClient) =>
        client.createDeployment(SITE_ID, {
          artifact: new File(["html"], "index.html"),
          expectedActiveDeploymentId: FIRST_DEPLOYMENT_ID,
          force: false,
        }),
    ],
  ] as const)(
    "rejects an operation-specific error mismatch: %s",
    async (_name, status, code, request) => {
      const client = clientFor(
        vi
          .fn<FetchTransport>()
          .mockResolvedValue(
            jsonResponse(
              { error: { code, message: "Mismatched", details: {} } },
              status,
            ),
          ),
      );

      await expect(request(client)).rejects.toMatchObject({
        exitCode: 7,
        code: "MALFORMED_RESPONSE",
        details: { status },
      });
    },
  );

  it("maps a transport rejection without leaking its cause", async () => {
    const client = clientFor(
      vi.fn<FetchTransport>().mockRejectedValue(new TypeError("socket secret")),
    );
    await expect(client.listSites()).rejects.toMatchObject({
      exitCode: 6,
      code: "NETWORK_ERROR",
      message: "The Management API could not be reached.",
      details: { apiUrl: API_URL },
    });
  });

  it("applies the ordinary request timeout to credential and transport work", async () => {
    vi.useFakeTimers();
    const client = new PageApiClient({
      apiUrl: API_URL,
      credentialProvider: {
        async getCredential(signal) {
          return new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        },
      },
      signal: new AbortController().signal,
      fetchTransport: vi.fn<FetchTransport>(),
    });
    const request = client.listSites();
    const assertion = expect(request).rejects.toMatchObject({
      exitCode: 6,
      code: "REQUEST_TIMEOUT",
      details: { timeoutMs: MANAGEMENT_REQUEST_TIMEOUT_MS },
    });
    await vi.advanceTimersByTimeAsync(MANAGEMENT_REQUEST_TIMEOUT_MS);
    await assertion;
  });

  it.each(ordinaryRequestCases)(
    "returns the $name timeout when its transport ignores abort",
    async (testCase) => {
      vi.useFakeTimers();
      const transport = controlledTransport();
      const client = clientFor(transport.fetch);
      let requestFinished = false;
      const request = testCase.request(client).finally(() => {
        requestFinished = true;
      });
      await transport.started;
      expect(transport.requestSignal()).toBeInstanceOf(AbortSignal);
      expect(transport.requestSignal()?.aborted).toBe(false);
      expect(transport.abortCalls()).toBe(0);
      expect(transport.isSettled()).toBe(false);
      const assertion = expect(request).rejects.toMatchObject({
        exitCode: 6,
        code: "REQUEST_TIMEOUT",
        details: { timeoutMs: MANAGEMENT_REQUEST_TIMEOUT_MS },
      });

      await vi.advanceTimersByTimeAsync(MANAGEMENT_REQUEST_TIMEOUT_MS);
      await assertion;
      expect(requestFinished).toBe(true);
      expect(transport.requestSignal()).toBeInstanceOf(AbortSignal);
      expect(transport.requestSignal()?.aborted).toBe(true);
      expect(transport.abortCalls()).toBe(1);
      expect(transport.isSettled()).toBe(false);

      transport.release(new TypeError("late transport failure"));
      await vi.runAllTicks();
    },
  );

  it.each(uploadRequestCases)(
    "waits for the $name transport to release its body after abort",
    async (testCase) => {
      vi.useFakeTimers();
      const transport = controlledTransport();
      const client = clientFor(transport.fetch);
      let requestFinished = false;
      const request = testCase.request(client).finally(() => {
        requestFinished = true;
      });
      await transport.started;
      expect(transport.requestSignal()).toBeInstanceOf(AbortSignal);
      expect(transport.requestSignal()?.aborted).toBe(false);
      expect(transport.abortCalls()).toBe(0);
      expect(transport.isSettled()).toBe(false);
      const assertion = expect(request).rejects.toMatchObject({
        exitCode: 6,
        code: "REQUEST_TIMEOUT",
        details: { timeoutMs: ARTIFACT_UPLOAD_TIMEOUT_MS },
      });

      await vi.advanceTimersByTimeAsync(ARTIFACT_UPLOAD_TIMEOUT_MS);
      expect(requestFinished).toBe(false);
      expect(transport.requestSignal()).toBeInstanceOf(AbortSignal);
      expect(transport.requestSignal()?.aborted).toBe(true);
      expect(transport.abortCalls()).toBe(1);
      expect(transport.isSettled()).toBe(false);

      transport.release(new TypeError("upload body released"));
      await assertion;
      expect(requestFinished).toBe(true);
      expect(transport.isSettled()).toBe(true);
    },
  );
});

function clientFor(fetchTransport: FetchTransport): PageApiClient {
  return new PageApiClient({
    apiUrl: API_URL,
    credentialProvider: new AnonymousCredentialProvider(),
    signal: new AbortController().signal,
    fetchTransport,
  });
}

function controlledTransport(): {
  fetch: FetchTransport;
  started: Promise<void>;
  release(error: unknown): void;
  requestSignal(): AbortSignal | null;
  abortCalls(): number;
  isSettled(): boolean;
} {
  let rejectTransport!: (error: unknown) => void;
  let signal: AbortSignal | null = null;
  let observedAbortCalls = 0;
  let settled = false;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const response = new Promise<Response>((_resolve, reject) => {
    rejectTransport = reject;
  });
  return {
    fetch: (_input, init) => {
      signal = init?.signal ?? null;
      signal?.addEventListener(
        "abort",
        () => {
          observedAbortCalls += 1;
        },
        { once: true },
      );
      markStarted();
      return response;
    },
    started,
    release(error) {
      if (signal?.aborted !== true) {
        throw new Error("Cannot release transport before request abort");
      }
      settled = true;
      rejectTransport(error);
    },
    requestSignal: () => signal,
    abortCalls: () => observedAbortCalls,
    isSettled: () => settled,
  };
}

function summary() {
  const { deployments: _deployments, ...siteSummary } = detail();
  return siteSummary;
}

function detail(
  overrides: Partial<SiteDetailResponse> = {},
): SiteDetailResponse {
  const activeId = overrides.activeDeploymentId ?? FIRST_DEPLOYMENT_ID;
  return {
    id: SITE_ID,
    name: "Report",
    slug: "report",
    isSystem: false,
    artifactUrl: "https://pages.example/s/report/",
    activeDeploymentId: activeId,
    createdAt: "2026-08-19T00:00:00.000Z",
    updatedAt: "2026-08-19T00:01:00.000Z",
    retention: { mode: "finite", days: 14 },
    lifecycle: {
      status: "active",
      lastActivityAt: "2026-08-19T00:01:00.000Z",
      expiresAt: "2026-09-02T00:01:00.000Z",
    },
    deployments: [
      {
        id: FIRST_DEPLOYMENT_ID,
        versionNumber: 1,
        label: "Initial deployment",
        sourceKind: "html",
        sourceFilename: "report.html",
        fileCount: 1,
        totalBytes: 12,
        createdAt: "2026-08-19T00:00:00.000Z",
        isActive: activeId === FIRST_DEPLOYMENT_ID,
      },
      {
        id: SECOND_DEPLOYMENT_ID,
        versionNumber: 2,
        label: "Fix",
        sourceKind: "html",
        sourceFilename: "report.html",
        fileCount: 1,
        totalBytes: 14,
        createdAt: "2026-08-19T00:01:00.000Z",
        isActive: activeId === SECOND_DEPLOYMENT_ID,
      },
    ],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "x-request-id": "request-id",
    },
  });
}
