import { describe, expect, it, vi } from "vitest";

import type {
  RetentionPolicy,
  SiteDetailResponse,
} from "@static-html-publishing/contracts";

import { AnonymousCredentialProvider } from "../api/credential-provider.js";
import type { FetchTransport, PageApi } from "../api/page-api.js";
import type { ArtifactPreparer, PreparedArtifact } from "../artifacts/index.js";
import { CliError } from "../cli-error.js";
import { parseSiteTarget } from "../targets/site-target.js";
import {
  createCommandHandlers,
  type RemoteCommandContext,
} from "./command-handlers.js";

const SITE_ID = "550e8400-e29b-41d4-a716-446655440000";
const FIRST_DEPLOYMENT_ID = "550e8400-e29b-41d4-a716-446655440001";
const SECOND_DEPLOYMENT_ID = "550e8400-e29b-41d4-a716-446655440002";
const URL = "https://pages.example/s/report/";

describe("remote command handlers", () => {
  it("creates a fire-and-forget Site from the prepared absolute path and disposes it", async () => {
    const prepared = preparedArtifact();
    const artifactPreparer = preparer(prepared);
    const pageApi = fakePageApi();
    const handlers = createCommandHandlers({
      artifactPreparer,
      pageApiFactory: () => pageApi,
    });

    const result = await handlers.deploy({
      ...context(),
      cwd: "/workspace/project",
      path: "dist/index.html",
      name: "Report",
      label: "First",
      retention: { mode: "finite", days: 30 },
      force: false,
    });

    expect(artifactPreparer.prepare).toHaveBeenCalledWith(
      "/workspace/project/dist/index.html",
      expect.any(AbortSignal),
    );
    expect(pageApi.createSite).toHaveBeenCalledWith({
      artifact: prepared.file,
      name: "Report",
      label: "First",
      retention: { mode: "finite", days: 30 },
    });
    expect(result).toEqual({
      data: {
        site: detail(),
        deployment: detail().deployments[0],
      },
      humanLines: [
        "Deployed version 1",
        `Site: ${SITE_ID}`,
        "Retention: 14 days",
        "Expires: 2026-09-02T00:01:00.000Z",
        `URL: ${URL}`,
      ],
      artifactUrl: URL,
    });
    expect(prepared.dispose).toHaveBeenCalledOnce();
  });

  it("requests and renders exactly one audit page with a reusable continuation command", async () => {
    const pageApi = fakePageApi();
    vi.mocked(pageApi.listAuditEvents).mockResolvedValue(
      apiResult({
        events: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            occurredAt: Date.parse("2026-08-21T00:00:00.000Z"),
            requestId: "req-1",
            correlationId: "22222222-2222-4222-8222-222222222222",
            actor: { type: "anonymous", id: null },
            action: "site.deleted",
            resourceType: "site",
            resourceId: SITE_ID,
            outcome: "succeeded",
            errorCode: null,
            metadata: { siteId: SITE_ID, isSystem: false },
          },
        ],
        nextCursor: "opaque-next",
      }),
    );
    const handlers = createCommandHandlers({ pageApiFactory: () => pageApi });
    const filter = {
      since: null,
      action: null,
      resourceId: SITE_ID,
      outcome: null,
      limit: 1,
      cursor: null,
    };

    const result = await handlers.auditList({ ...context(), filter });

    expect(pageApi.listAuditEvents).toHaveBeenCalledOnce();
    expect(pageApi.listAuditEvents).toHaveBeenCalledWith(filter);
    expect(result.data).toMatchObject({ nextCursor: "opaque-next" });
    expect(result.jsonDocument).toEqual(result.data);
    expect(result.humanLines.at(-1)).toBe(
      "Next: page audit list --cursor opaque-next --limit 1",
    );
  });

  it("streams a prepared File through the command handler and generated multipart client", async () => {
    const artifact = new StreamingOnlyFile(
      ["<!doctype html><h1>Streaming report</h1>"],
      "streaming.html",
      { type: "text/html; charset=utf-8" },
    );
    const prepared: PreparedArtifact = {
      file: artifact,
      dispose: vi.fn().mockResolvedValue(undefined),
    };
    let recordedMultipart = "";
    const fetchTransport = vi.fn<FetchTransport>(async (input, init) => {
      expect(input).toBe("https://api.example/api/sites");
      expect(init?.method).toBe("POST");
      const formData = init?.body as FormData;
      expect(formData.get("artifact")).toBe(artifact);
      recordedMultipart = await consumeRequestBody(
        new Request("https://api.example/api/sites", init),
      );
      return jsonResponse(detail(), 201);
    });
    const handlers = createCommandHandlers({
      artifactPreparer: preparer(prepared),
      fetchTransport,
    });

    await expect(fullBodyBufferMutation(artifact)).rejects.toThrow(
      "arrayBuffer must not be called",
    );
    await expect(artifact.bytes()).rejects.toThrow("bytes must not be called");
    await expect(artifact.text()).rejects.toThrow("text must not be called");
    await expect(
      handlers.deploy({
        ...context(),
        cwd: "/workspace",
        path: "streaming.html",
        force: false,
      }),
    ).resolves.toMatchObject({ data: { site: { id: SITE_ID } } });

    expect(recordedMultipart).toContain(
      'filename="streaming.html"\r\nContent-Type: text/html; charset=utf-8',
    );
    expect(recordedMultipart).toContain("<h1>Streaming report</h1>");
    expect(fetchTransport).toHaveBeenCalledOnce();
    expect(prepared.dispose).toHaveBeenCalledOnce();
  });

  it("resolves an update before sending the observed active deployment and force", async () => {
    const prepared = preparedArtifact();
    const pageApi = fakePageApi();
    vi.mocked(pageApi.createDeployment).mockResolvedValue(
      apiResult(detail({ activeDeploymentId: SECOND_DEPLOYMENT_ID })),
    );
    const handlers = createCommandHandlers({
      artifactPreparer: preparer(prepared),
      pageApiFactory: () => pageApi,
    });
    const target = parseSiteTarget(URL);

    const result = await handlers.deploy({
      ...context(),
      cwd: "/workspace",
      path: "site.zip",
      target,
      label: "Fix",
      force: true,
    });

    expect(pageApi.resolveSite).toHaveBeenCalledWith(target);
    expect(pageApi.createDeployment).toHaveBeenCalledWith(SITE_ID, {
      artifact: prepared.file,
      expectedActiveDeploymentId: FIRST_DEPLOYMENT_ID,
      label: "Fix",
      force: true,
    });
    expect(result.data).toEqual({
      site: detail({ activeDeploymentId: SECOND_DEPLOYMENT_ID }),
      deployment: detail({ activeDeploymentId: SECOND_DEPLOYMENT_ID })
        .deployments[1],
    });
    expect(prepared.dispose).toHaveBeenCalledOnce();
  });

  it("disposes prepared input after a server rejection without replacing the original error", async () => {
    const prepared = preparedArtifact();
    vi.mocked(prepared.dispose).mockRejectedValue(
      new Error("cleanup also failed"),
    );
    const pageApi = fakePageApi();
    const serverError = new CliError(
      "STALE_DEPLOYMENT",
      "Another client updated this Site.",
    );
    vi.mocked(pageApi.createSite).mockRejectedValue(serverError);
    const handlers = createCommandHandlers({
      artifactPreparer: preparer(prepared),
      pageApiFactory: () => pageApi,
    });

    await expect(
      handlers.deploy({
        ...context(),
        cwd: "/workspace",
        path: "site.zip",
        force: false,
      }),
    ).rejects.toBe(serverError);
    expect(prepared.dispose).toHaveBeenCalledOnce();
  });

  it("disposes prepared input when an Artifact URL resolves to another origin", async () => {
    const prepared = preparedArtifact();
    const pageApi = fakePageApi();
    const targetError = new CliError(
      "INVALID_SITE_TARGET",
      "The Artifact URL belongs to a different Artifact origin.",
    );
    vi.mocked(pageApi.resolveSite).mockRejectedValue(targetError);
    const handlers = createCommandHandlers({
      artifactPreparer: preparer(prepared),
      pageApiFactory: () => pageApi,
    });

    await expect(
      handlers.deploy({
        ...context(),
        cwd: "/workspace",
        path: "site.zip",
        target: parseSiteTarget(URL),
        force: false,
      }),
    ).rejects.toBe(targetError);
    expect(pageApi.createDeployment).not.toHaveBeenCalled();
    expect(prepared.dispose).toHaveBeenCalledOnce();
  });

  it("fails a completed deploy when its local artifact resources cannot be released", async () => {
    const prepared = preparedArtifact();
    const cleanupError = new Error("cleanup failed");
    vi.mocked(prepared.dispose).mockRejectedValue(cleanupError);
    const handlers = createCommandHandlers({
      artifactPreparer: preparer(prepared),
      pageApiFactory: () => fakePageApi(),
    });

    await expect(
      handlers.deploy({
        ...context(),
        cwd: "/workspace",
        path: "site.zip",
        force: false,
      }),
    ).rejects.toBe(cleanupError);
  });

  it("does not create an API client when artifact preflight fails", async () => {
    const inputError = new CliError(
      "ROOT_INDEX_REQUIRED",
      "index.html is required",
    );
    const artifactPreparer: ArtifactPreparer = {
      prepare: vi.fn().mockRejectedValue(inputError),
    };
    const pageApiFactory = vi.fn(() => fakePageApi());
    const handlers = createCommandHandlers({
      artifactPreparer,
      pageApiFactory,
    });

    await expect(
      handlers.deploy({
        ...context(),
        cwd: "/workspace",
        path: "dist",
        force: false,
      }),
    ).rejects.toBe(inputError);
    expect(pageApiFactory).not.toHaveBeenCalled();
  });

  it("does not upload when a UUID lookup returns a different canonical Site", async () => {
    const prepared = preparedArtifact();
    const fetchTransport = vi
      .fn<FetchTransport>()
      .mockResolvedValue(
        jsonResponse(detail({ id: "550e8400-e29b-41d4-a716-446655440099" })),
      );
    const handlers = createCommandHandlers({
      artifactPreparer: preparer(prepared),
      fetchTransport,
    });

    await expect(
      handlers.deploy({
        ...context(),
        cwd: "/workspace",
        path: "site.zip",
        target: { kind: "site-id", siteId: SITE_ID },
        force: false,
      }),
    ).rejects.toMatchObject({
      exitCode: 7,
      code: "MALFORMED_RESPONSE",
    });
    expect(fetchTransport).toHaveBeenCalledOnce();
    expect(fetchTransport.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(prepared.dispose).toHaveBeenCalledOnce();
  });

  it("returns exact list, show, and history contracts from the latest resolved state", async () => {
    const pageApi = fakePageApi();
    const handlers = createCommandHandlers({ pageApiFactory: () => pageApi });
    const target = { kind: "site-id" as const, siteId: SITE_ID };

    const list = await handlers.list(context());
    const show = await handlers.show({ ...context(), target });
    const history = await handlers.history({ ...context(), target });

    expect(list).toEqual({
      data: { sites: [summary()] },
      humanLines: [
        "SITE ID\tNAME\tSTATUS\tUPDATED\tURL",
        `${SITE_ID}\tReport\tactive\t2026-08-19T00:01:00.000Z\t${URL}`,
      ],
    });
    expect(show).toEqual({
      data: { site: detail(), deployment: null },
      humanLines: [
        `Site: ${SITE_ID}`,
        "Name: Report",
        "Status: active",
        "Active version: 1",
        "Retention: 14 days",
        "Expires: 2026-09-02T00:01:00.000Z",
        `URL: ${URL}`,
      ],
    });
    expect(history).toEqual({
      data: {
        siteId: SITE_ID,
        artifactUrl: URL,
        deployments: detail().deployments,
      },
      humanLines: [
        `History for ${SITE_ID}`,
        "VERSION\tLABEL\tCREATED\tACTIVE",
        "1\tInitial deployment\t2026-08-19T00:00:00.000Z\tyes",
        "2\tFix\t2026-08-19T00:01:00.000Z\tno",
      ],
    });
  });

  it.each([
    {
      lifecycle: "a permanent Site",
      site: detail({
        retention: { mode: "forever" },
        lifecycle: {
          status: "active",
          lastActivityAt: "2026-08-19T00:01:00.000Z",
          expiresAt: null,
        },
      }),
      expected: ["Retention: forever"],
    },
    {
      lifecycle: "a Site that still has time left",
      site: detail(),
      expected: ["Retention: 14 days", "Expires: 2026-09-02T00:01:00.000Z"],
    },
    {
      lifecycle: "an expired Site that restore can still recover",
      site: detail({
        lifecycle: {
          status: "expired",
          lastActivityAt: "2026-08-19T00:01:00.000Z",
          expiredAt: "2026-09-02T00:01:00.000Z",
          purgeAfter: "2026-09-05T00:01:00.000Z",
        },
      }),
      expected: [
        "Retention: 14 days",
        "Expired: 2026-09-02T00:01:00.000Z",
        "Purge after: 2026-09-05T00:01:00.000Z",
      ],
    },
  ])(
    "states the retention deadline of $lifecycle without a second command",
    async ({ site, expected }) => {
      const pageApi = fakePageApi();
      vi.mocked(pageApi.createSite).mockResolvedValue(apiResult(site));
      vi.mocked(pageApi.resolveSite).mockResolvedValue(apiResult(site));
      const handlers = createCommandHandlers({
        artifactPreparer: preparer(preparedArtifact()),
        pageApiFactory: () => pageApi,
      });

      const deployed = await handlers.deploy({
        ...context(),
        cwd: "/workspace/project",
        path: "index.html",
        force: false,
      });
      const shown = await handlers.show({
        ...context(),
        target: { kind: "site-id", siteId: SITE_ID },
      });

      expect(deployed.humanLines).toEqual([
        "Deployed version 1",
        `Site: ${SITE_ID}`,
        ...expected,
        `URL: ${URL}`,
      ]);
      expect(shown.humanLines).toEqual([
        `Site: ${SITE_ID}`,
        "Name: Report",
        `Status: ${site.lifecycle.status}`,
        "Active version: 1",
        ...expected,
        `URL: ${URL}`,
      ]);
    },
  );

  it("keeps terminal controls out of human list, show, and history output", async () => {
    const pageApi = fakePageApi();
    const unsafeDetail = detail({
      name: "Report\u001b]8;;https://evil.test\u0007link",
      deployments: detail().deployments.map((deployment, index) =>
        index === 0 ? { ...deployment, label: "release\u009b31m" } : deployment,
      ),
    });
    vi.mocked(pageApi.listSites).mockResolvedValue(
      apiResult({
        sites: [
          {
            ...summary(),
            name: unsafeDetail.name,
          },
        ],
      }),
    );
    vi.mocked(pageApi.resolveSite).mockResolvedValue(apiResult(unsafeDetail));
    const handlers = createCommandHandlers({ pageApiFactory: () => pageApi });
    const target = { kind: "site-id" as const, siteId: SITE_ID };

    const humanOutput = [
      ...(await handlers.list(context())).humanLines,
      ...(await handlers.show({ ...context(), target })).humanLines,
      ...(await handlers.history({ ...context(), target })).humanLines,
    ].join("\n");

    expect(humanOutput).not.toMatch(
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u,
    );
    expect(humanOutput).toContain("Report�]8;;https://evil.test�link");
    expect(humanOutput).toContain("release�31m");
  });

  it("rolls back by immutable deployment ID without creating a version", async () => {
    const pageApi = fakePageApi();
    const handlers = createCommandHandlers({ pageApiFactory: () => pageApi });

    const result = await handlers.rollback({
      ...context(),
      target: { kind: "site-id", siteId: SITE_ID },
      version: 2,
    });

    expect(pageApi.rollback).toHaveBeenCalledWith(
      SITE_ID,
      SECOND_DEPLOYMENT_ID,
    );
    expect(result.data).toEqual({ site: detail(), deployment: null });
  });

  it("rejects a missing rollback version before mutation", async () => {
    const pageApi = fakePageApi();
    const handlers = createCommandHandlers({ pageApiFactory: () => pageApi });

    await expect(
      handlers.rollback({
        ...context(),
        target: { kind: "site-id", siteId: SITE_ID },
        version: 9,
      }),
    ).rejects.toMatchObject({
      exitCode: 7,
      code: "DEPLOYMENT_VERSION_NOT_FOUND",
      details: { siteId: SITE_ID, version: 9 },
    });
    expect(pageApi.rollback).not.toHaveBeenCalled();
  });

  it("rejects inconsistent active and duplicate version data from the API", async () => {
    const pageApi = fakePageApi();
    const missingActive = detail({
      activeDeploymentId: "550e8400-e29b-41d4-a716-446655440099",
    });
    vi.mocked(pageApi.resolveSite)
      .mockResolvedValueOnce(apiResult(missingActive))
      .mockResolvedValueOnce(
        apiResult({
          ...detail(),
          deployments: [
            detail().deployments[0]!,
            { ...detail().deployments[1]!, versionNumber: 1 },
          ],
        }),
      );
    const handlers = createCommandHandlers({ pageApiFactory: () => pageApi });
    const target = { kind: "site-id" as const, siteId: SITE_ID };

    await expect(handlers.show({ ...context(), target })).rejects.toMatchObject(
      {
        exitCode: 7,
        code: "MALFORMED_RESPONSE",
      },
    );
    await expect(
      handlers.rollback({ ...context(), target, version: 1 }),
    ).rejects.toMatchObject({
      exitCode: 7,
      code: "MALFORMED_RESPONSE",
      details: { siteId: SITE_ID, reason: "Version 1 is duplicated." },
    });
    expect(pageApi.rollback).not.toHaveBeenCalled();
  });

  it("uses the canonical Site ID for retention, restore, delete, and open", async () => {
    const pageApi = fakePageApi();
    const handlers = createCommandHandlers({ pageApiFactory: () => pageApi });
    const target = parseSiteTarget(URL);
    const forever: RetentionPolicy = { mode: "forever" };
    vi.mocked(pageApi.updateRetention).mockResolvedValue(
      apiResult(
        detail({
          retention: forever,
          lifecycle: {
            status: "active",
            lastActivityAt: "2026-08-19T00:01:00.000Z",
            expiresAt: null,
          },
        }),
      ),
    );

    const retention = await handlers.retention({
      ...context(),
      target,
      retention: forever,
    });
    const restore = await handlers.restore({ ...context(), target });
    const deleted = await handlers.delete({ ...context(), target });
    const opened = await handlers.resolveOpen({ ...context(), target });

    expect(pageApi.updateRetention).toHaveBeenCalledWith(SITE_ID, forever);
    expect(pageApi.restore).toHaveBeenCalledWith(SITE_ID);
    expect(pageApi.deleteSite).toHaveBeenCalledWith(SITE_ID);
    expect(retention.humanLines).toEqual([
      `Retention updated for ${SITE_ID}`,
      "Retention: forever",
    ]);
    expect(restore.data).toEqual({ site: detail(), deployment: null });
    expect(deleted.data).toEqual({ deleted: true, siteId: SITE_ID });
    expect(opened).toEqual({ artifactUrl: URL });
  });

  it("reports an empty list without inventing a Site", async () => {
    const pageApi = fakePageApi();
    vi.mocked(pageApi.listSites).mockResolvedValue(apiResult({ sites: [] }));
    const handlers = createCommandHandlers({ pageApiFactory: () => pageApi });

    await expect(handlers.list(context())).resolves.toEqual({
      data: { sites: [] },
      humanLines: ["No Sites found."],
    });
  });
});

function context(): RemoteCommandContext {
  return {
    apiUrl: "https://api.example",
    credentialProvider: new AnonymousCredentialProvider(),
    signal: new AbortController().signal,
  };
}

function preparer(prepared: PreparedArtifact): ArtifactPreparer {
  return { prepare: vi.fn().mockResolvedValue(prepared) };
}

function preparedArtifact(): PreparedArtifact {
  return {
    file: new File(["<h1>Report</h1>"], "report.html"),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
}

class StreamingOnlyFile extends File {
  override arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.reject(new Error("arrayBuffer must not be called"));
  }

  override bytes(): Promise<Uint8Array<ArrayBuffer>> {
    return Promise.reject(new Error("bytes must not be called"));
  }

  override text(): Promise<string> {
    return Promise.reject(new Error("text must not be called"));
  }
}

async function fullBodyBufferMutation(file: File): Promise<number> {
  return (await file.arrayBuffer()).byteLength;
}

async function consumeRequestBody(request: Request): Promise<string> {
  if (request.body === null) {
    throw new Error("Expected a multipart request body");
  }
  const decoder = new TextDecoder();
  let body = "";
  for await (const chunk of request.body) {
    body += decoder.decode(chunk, { stream: true });
  }
  return body + decoder.decode();
}

function fakePageApi(): PageApi {
  return {
    listSites: vi.fn().mockResolvedValue(apiResult({ sites: [summary()] })),
    listAuditEvents: vi
      .fn()
      .mockResolvedValue(apiResult({ events: [], nextCursor: null })),
    createSite: vi.fn().mockResolvedValue(apiResult(detail())),
    resolveSite: vi.fn().mockResolvedValue(apiResult(detail())),
    createDeployment: vi
      .fn()
      .mockResolvedValue(
        apiResult(detail({ activeDeploymentId: SECOND_DEPLOYMENT_ID })),
      ),
    rollback: vi.fn().mockResolvedValue(apiResult(detail())),
    updateRetention: vi.fn().mockResolvedValue(apiResult(detail())),
    restore: vi.fn().mockResolvedValue(apiResult(detail())),
    deleteSite: vi.fn().mockResolvedValue(apiResult(undefined)),
  };
}

function apiResult<T>(data: T): { data: T; requestId: string } {
  return { data, requestId: "request-id" };
}

function summary() {
  const { deployments: _deployments, ...value } = detail();
  return value;
}

function detail(
  overrides: Partial<SiteDetailResponse> = {},
): SiteDetailResponse {
  const activeDeploymentId =
    overrides.activeDeploymentId ?? FIRST_DEPLOYMENT_ID;
  return {
    id: SITE_ID,
    name: "Report",
    slug: "report",
    isSystem: false,
    artifactUrl: URL,
    activeDeploymentId,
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
        totalBytes: 15,
        createdAt: "2026-08-19T00:00:00.000Z",
        isActive: activeDeploymentId === FIRST_DEPLOYMENT_ID,
      },
      {
        id: SECOND_DEPLOYMENT_ID,
        versionNumber: 2,
        label: "Fix",
        sourceKind: "html",
        sourceFilename: "report.html",
        fileCount: 1,
        totalBytes: 17,
        createdAt: "2026-08-19T00:01:00.000Z",
        isActive: activeDeploymentId === SECOND_DEPLOYMENT_ID,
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
