import { describe, expect, it, vi } from "vitest";

import {
  FIRST_DEPLOYMENT_ID,
  SITE_ID,
  siteDetail,
  siteSummary,
} from "../test-fixtures.js";
import {
  ApiError,
  MALFORMED_RESPONSE_MESSAGE,
  SiteApiClient,
  type FetchTransport,
} from "./site-api.js";

describe("SiteApiClient", () => {
  it("calls the default fetch transport with the global receiver", async () => {
    const receiverAwareFetch = vi.fn<FetchTransport>(function (
      this: typeof globalThis,
    ) {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return Promise.resolve(jsonResponse({ sites: [siteSummary()] }));
    });
    vi.stubGlobal("fetch", receiverAwareFetch);

    try {
      const client = new SiteApiClient("http://localhost:3000///");

      await expect(client.listSites()).resolves.toEqual({
        sites: [siteSummary()],
      });
      expect(receiverAwareFetch).toHaveBeenCalledWith(
        "http://localhost:3000/api/sites",
        { method: "GET" },
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("parses the documented list response", async () => {
    const fetchTransport = responseFetch(
      jsonResponse({ sites: [siteSummary()] }),
    );
    const client = new SiteApiClient("http://localhost:3000/", fetchTransport);

    await expect(client.listSites()).resolves.toEqual({
      sites: [siteSummary()],
    });
    expect(fetchTransport).toHaveBeenCalledWith(
      "http://localhost:3000/api/sites",
      { method: "GET" },
    );
  });

  it("creates a multipart site request without setting a content type", async () => {
    const fetchTransport = responseFetch(jsonResponse(siteDetail(), 201));
    const client = new SiteApiClient("", fetchTransport);
    const artifact = new File(["<h1>Welcome</h1>"], "welcome.html");

    await client.createSite({ name: "Welcome", slug: "welcome", artifact });

    const [url, init] = firstRequest(fetchTransport);
    expect(url).toBe("/api/sites");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toBeUndefined();
    expect(init?.body).toBeInstanceOf(FormData);
    const body = init?.body as FormData;
    expect(body.get("name")).toBe("Welcome");
    expect(body.get("slug")).toBe("welcome");
    expect(body.get("artifact")).toBe(artifact);
    expect((body.get("artifact") as File).name).toBe("welcome.html");
  });

  it("uses the documented paths and bodies for detail mutations", async () => {
    const fetchTransport = vi
      .fn<FetchTransport>()
      .mockResolvedValueOnce(jsonResponse(siteDetail()))
      .mockResolvedValueOnce(jsonResponse(siteDetail(), 201))
      .mockResolvedValueOnce(jsonResponse(siteDetail()))
      .mockResolvedValueOnce(jsonResponse(siteDetail()))
      .mockResolvedValueOnce(jsonResponse(siteDetail()));
    const client = new SiteApiClient("", fetchTransport);
    const artifact = new File(["updated"], "updated.html");

    await client.getSite(SITE_ID);
    await client.publishDeployment(SITE_ID, artifact, FIRST_DEPLOYMENT_ID, {
      label: "Mobile fix",
      force: true,
    });
    await client.rollback(SITE_ID, FIRST_DEPLOYMENT_ID);
    await client.updateRetention(SITE_ID, { mode: "finite", days: 30 });
    await client.restore(SITE_ID);

    expect(fetchTransport.mock.calls[0]?.[0]).toBe(`/api/sites/${SITE_ID}`);
    const publishInit = fetchTransport.mock.calls[1]?.[1];
    expect(fetchTransport.mock.calls[1]?.[0]).toBe(
      `/api/sites/${SITE_ID}/deployments`,
    );
    expect((publishInit?.body as FormData).get("artifact")).toBe(artifact);
    expect(
      (publishInit?.body as FormData).get("expectedActiveDeploymentId"),
    ).toBe(FIRST_DEPLOYMENT_ID);
    expect((publishInit?.body as FormData).get("label")).toBe("Mobile fix");
    expect((publishInit?.body as FormData).get("force")).toBe("true");
    expect(((publishInit?.body as FormData).get("artifact") as File).name).toBe(
      "updated.html",
    );
    const rollbackInit = fetchTransport.mock.calls[2]?.[1];
    expect(fetchTransport.mock.calls[2]?.[0]).toBe(
      `/api/sites/${SITE_ID}/rollback`,
    );
    expect(rollbackInit).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deploymentId: FIRST_DEPLOYMENT_ID }),
    });
    expect(fetchTransport.mock.calls[3]).toEqual([
      `/api/sites/${SITE_ID}/retention`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "finite", days: 30 }),
      },
    ]);
    expect(fetchTransport.mock.calls[4]).toEqual([
      `/api/sites/${SITE_ID}/restore`,
      { method: "POST" },
    ]);
  });

  it("sends a forever retention policy without inventing a days field", async () => {
    const fetchTransport = responseFetch(
      jsonResponse(
        siteDetail({
          retention: { mode: "forever" },
          lifecycle: {
            status: "active",
            lastActivityAt: "2026-08-16T08:30:00.000Z",
            expiresAt: null,
          },
        }),
      ),
    );
    const client = new SiteApiClient("", fetchTransport);

    const response = await client.updateRetention(SITE_ID, { mode: "forever" });

    expect(response.retention).toEqual({ mode: "forever" });
    expect(firstRequest(fetchTransport)[1]?.body).toBe(
      JSON.stringify({ mode: "forever" }),
    );
  });

  it("omits optional deployment fields when the Web publishes normally", async () => {
    const fetchTransport = responseFetch(jsonResponse(siteDetail(), 201));
    const client = new SiteApiClient("", fetchTransport);
    const artifact = new File(["updated"], "updated.html");

    await client.publishDeployment(SITE_ID, artifact, FIRST_DEPLOYMENT_ID);

    const init = firstRequest(fetchTransport)[1];
    expect(init?.headers).toBeUndefined();
    const body = init?.body as FormData;
    expect(body.has("label")).toBe(false);
    expect(body.has("force")).toBe(false);
  });

  it.each([
    [
      "retention",
      (client: SiteApiClient) =>
        client.updateRetention(SITE_ID, { mode: "finite", days: 30 }),
    ],
    ["restore", (client: SiteApiClient) => client.restore(SITE_ID)],
  ])("rejects a malformed %s success response", async (_operation, request) => {
    const client = new SiteApiClient(
      "",
      responseFetch(
        jsonResponse({ ...siteDetail(), lifecycle: { status: "active" } }),
      ),
    );

    const error = await request(client).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      message: MALFORMED_RESPONSE_MESSAGE,
      code: null,
    });
  });

  it("accepts only the documented empty delete response", async () => {
    const fetchTransport = responseFetch(new Response(null, { status: 204 }));
    const client = new SiteApiClient("", fetchTransport);

    await expect(client.deleteSite(SITE_ID)).resolves.toBeUndefined();
    expect(fetchTransport).toHaveBeenCalledWith(`/api/sites/${SITE_ID}`, {
      method: "DELETE",
    });
  });

  it("converts a documented HTTP error into ApiError", async () => {
    const fetchTransport = responseFetch(
      jsonResponse(
        {
          error: {
            code: "SLUG_CONFLICT",
            message: "網址識別字已被使用",
            details: { slug: "handbook" },
          },
        },
        409,
      ),
    );
    const client = new SiteApiClient("", fetchTransport);
    const artifact = new File(["<h1>Handbook</h1>"], "handbook.html");

    const error = await client
      .createSite({ name: "Handbook", slug: "handbook", artifact })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 409,
      code: "SLUG_CONFLICT",
      message: "網址識別字已被使用",
      details: { slug: "handbook" },
    });
  });

  it.each([
    ["invalid JSON", new Response("not-json", { status: 200 })],
    ["invalid success schema", jsonResponse({ sites: [{ id: "not-a-uuid" }] })],
    [
      "invalid error schema",
      jsonResponse(
        {
          error: {
            code: "INTERNAL_ERROR",
            message: "details is required",
          },
        },
        500,
      ),
    ],
    ["unexpected delete status", new Response(null, { status: 200 })],
  ])("preserves the parse cause for %s", async (_case, response) => {
    const client = new SiteApiClient("", responseFetch(response));

    const error = await (
      _case === "unexpected delete status"
        ? client.deleteSite(SITE_ID)
        : client.listSites()
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      message: MALFORMED_RESPONSE_MESSAGE,
      code: null,
    });
    expect((error as ApiError).cause).toBeDefined();
  });

  it("rejects an undocumented status even when its body matches the success schema", async () => {
    const client = new SiteApiClient(
      "",
      responseFetch(jsonResponse({ sites: [siteSummary()] }, 202)),
    );

    const error = await client.listSites().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 202,
      message: MALFORMED_RESPONSE_MESSAGE,
      code: null,
      details: {},
    });
  });

  it("rejects an error code paired with another operation's status", async () => {
    const client = new SiteApiClient(
      "",
      responseFetch(
        jsonResponse(
          {
            error: {
              code: "SITE_EXPIRED",
              message: "This code is not valid when creating a Site",
              details: {},
            },
          },
          409,
        ),
      ),
    );

    const error = await client
      .createSite({
        name: "Handbook",
        slug: "handbook",
        artifact: new File(["html"], "index.html"),
      })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      status: 409,
      message: MALFORMED_RESPONSE_MESSAGE,
      code: null,
    });
  });

  it("rejects an Artifact URL that does not canonically identify its slug", async () => {
    const malformedSite = siteSummary({
      artifactUrl: "https://pages.example/s/other/?preview=1",
    });
    const client = new SiteApiClient(
      "",
      responseFetch(jsonResponse({ sites: [malformedSite] })),
    );

    await expect(client.listSites()).rejects.toMatchObject({
      status: 200,
      message: MALFORMED_RESPONSE_MESSAGE,
      code: null,
    });
  });

  it.each([
    [413, "LIMIT_EXCEEDED"],
    [422, "INVALID_ARTIFACT"],
  ] as const)(
    "rejects undocumented rollback HTTP %i even when the error body is canonical",
    async (status, code) => {
      const client = new SiteApiClient(
        "",
        responseFetch(
          jsonResponse(
            {
              error: {
                code,
                message: "This upload-only error cannot occur during rollback",
                details: {},
              },
            },
            status,
          ),
        ),
      );

      const error = await client
        .rollback(SITE_ID, FIRST_DEPLOYMENT_ID)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({
        status,
        message: MALFORMED_RESPONSE_MESSAGE,
        code: null,
        details: {},
      });
    },
  );
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function responseFetch(response: Response) {
  return vi.fn<FetchTransport>().mockResolvedValue(response);
}

function firstRequest(
  fetchTransport: ReturnType<typeof responseFetch>,
): [RequestInfo | URL, RequestInit | undefined] {
  const request = fetchTransport.mock.calls[0];
  if (request === undefined) {
    throw new Error("Expected fetch to be called");
  }
  return [request[0], request[1]];
}
