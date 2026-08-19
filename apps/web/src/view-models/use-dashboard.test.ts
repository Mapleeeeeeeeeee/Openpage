import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ApiError, type SiteApi } from "../api/site-api.js";
import {
  SITE_ID,
  activeLifecycle,
  deferred,
  expiredLifecycle,
  siteDetail,
  siteSummary,
} from "../test-fixtures.js";
import { useDashboard } from "./use-dashboard.js";

describe("useDashboard", () => {
  it("keeps expired sites in the owner list", async () => {
    const expiredSite = siteSummary({ lifecycle: expiredLifecycle() });
    const api = fakeApi();
    api.listSites.mockResolvedValue({ sites: [expiredSite] });

    const { result } = renderHook(() => useDashboard(api));

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.sites).toEqual([expiredSite]);
  });

  it("loads the current sites on mount", async () => {
    const api = fakeApi();
    api.listSites.mockResolvedValue({ sites: [siteSummary()] });

    const { result } = renderHook(() => useDashboard(api));

    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.sites).toEqual([siteSummary()]);
    expect(result.current.error).toBeNull();
  });

  it("guards duplicate creates and refreshes the list after success", async () => {
    const api = fakeApi();
    const creation = deferred<ReturnType<typeof siteDetail>>();
    api.listSites
      .mockResolvedValueOnce({ sites: [] })
      .mockResolvedValueOnce({ sites: [siteSummary()] });
    api.createSite.mockReturnValue(creation.promise);
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const input = {
      name: "Handbook",
      slug: "handbook",
      artifact: new File(["page"], "index.html"),
    };

    let firstResult!: Promise<unknown>;
    let duplicateResult!: Promise<unknown>;
    act(() => {
      firstResult = result.current.createSite(input);
      duplicateResult = result.current.createSite(input);
    });
    expect(result.current.pendingMutation).toEqual({ kind: "create" });
    await expect(duplicateResult).resolves.toBeNull();
    creation.resolve(siteDetail());
    await act(async () => firstResult);

    expect(api.createSite).toHaveBeenCalledTimes(1);
    expect(api.listSites).toHaveBeenCalledTimes(2);
    expect(result.current.createdSite).toEqual(siteDetail());
    expect(result.current.sites).toEqual([siteSummary()]);
    expect(result.current.pendingMutation).toBeNull();
  });

  it("rejects delete and restore while site creation is pending", async () => {
    const api = fakeApi();
    const creation = deferred<ReturnType<typeof siteDetail>>();
    api.listSites.mockResolvedValue({ sites: [siteSummary()] });
    api.createSite.mockReturnValue(creation.promise);
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let creationResult!: Promise<unknown>;
    act(() => {
      creationResult = result.current.createSite({
        name: "Handbook",
        slug: "handbook",
        artifact: new File(["page"], "index.html"),
      });
    });

    await expect(result.current.deleteSite(SITE_ID)).resolves.toBe(false);
    await expect(result.current.restore(SITE_ID)).resolves.toBe(false);
    expect(result.current.pendingMutation).toEqual({ kind: "create" });
    expect(api.deleteSite).not.toHaveBeenCalled();
    expect(api.restore).not.toHaveBeenCalled();

    creation.resolve(siteDetail());
    await act(async () => creationResult);
  });

  it("rejects create and restore while deletion is pending", async () => {
    const api = fakeApi();
    const deletion = deferred<void>();
    api.listSites.mockResolvedValue({ sites: [siteSummary()] });
    api.deleteSite.mockReturnValue(deletion.promise);
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let deletionResult!: Promise<boolean>;
    act(() => {
      deletionResult = result.current.deleteSite(SITE_ID);
    });

    await expect(
      result.current.createSite({
        name: "Handbook",
        slug: "handbook",
        artifact: new File(["page"], "index.html"),
      }),
    ).resolves.toBeNull();
    await expect(result.current.restore(SITE_ID)).resolves.toBe(false);
    expect(result.current.pendingMutation).toEqual({
      kind: "delete",
      siteId: SITE_ID,
    });
    expect(api.createSite).not.toHaveBeenCalled();
    expect(api.restore).not.toHaveBeenCalled();

    deletion.resolve();
    await act(async () => deletionResult);
  });

  it("rejects create and delete while restoration is pending", async () => {
    const expiredSite = siteSummary({ lifecycle: expiredLifecycle() });
    const restoration = deferred<ReturnType<typeof siteDetail>>();
    const api = fakeApi();
    api.listSites.mockResolvedValue({ sites: [expiredSite] });
    api.restore.mockReturnValue(restoration.promise);
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.sites).toEqual([expiredSite]));

    let restorationResult!: Promise<boolean>;
    act(() => {
      restorationResult = result.current.restore(SITE_ID);
    });

    await expect(
      result.current.createSite({
        name: "Handbook",
        slug: "handbook",
        artifact: new File(["page"], "index.html"),
      }),
    ).resolves.toBeNull();
    await expect(result.current.deleteSite(SITE_ID)).resolves.toBe(false);
    expect(result.current.pendingMutation).toEqual({
      kind: "restore",
      siteId: SITE_ID,
    });
    expect(api.createSite).not.toHaveBeenCalled();
    expect(api.deleteSite).not.toHaveBeenCalled();

    restoration.resolve(siteDetail());
    await act(async () => restorationResult);
  });

  it("keeps the response-format message and original error", async () => {
    const api = fakeApi();
    const parseCause = new Error("invalid response shape");
    const apiError = new ApiError(
      "伺服器回應格式不正確",
      200,
      null,
      {},
      { cause: parseCause },
    );
    api.listSites.mockRejectedValue(apiError);

    const { result } = renderHook(() => useDashboard(api));

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.error).toEqual({
      message: "伺服器回應格式不正確",
      originalError: apiError,
    });
  });

  it("removes a deleted site and guards another delete while pending", async () => {
    const api = fakeApi();
    const deletion = deferred<void>();
    api.listSites
      .mockResolvedValueOnce({ sites: [siteSummary()] })
      .mockResolvedValueOnce({ sites: [] });
    api.deleteSite.mockReturnValue(deletion.promise);
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let firstResult!: Promise<boolean>;
    let duplicateResult!: Promise<boolean>;
    act(() => {
      firstResult = result.current.deleteSite(SITE_ID);
      duplicateResult = result.current.deleteSite(SITE_ID);
    });
    expect(result.current.pendingMutation).toEqual({
      kind: "delete",
      siteId: SITE_ID,
    });
    await expect(duplicateResult).resolves.toBe(false);
    deletion.resolve();
    await act(async () => firstResult);

    expect(api.deleteSite).toHaveBeenCalledTimes(1);
    expect(result.current.sites).toEqual([]);
    expect(result.current.pendingMutation).toBeNull();
  });

  it("reports a connection error without clearing existing sites", async () => {
    const api = fakeApi();
    api.listSites.mockResolvedValue({ sites: [siteSummary()] });
    api.deleteSite.mockRejectedValue(new TypeError("fetch failed"));
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => result.current.deleteSite(SITE_ID));

    expect(result.current.sites).toEqual([siteSummary()]);
    expect(result.current.error?.message).toBe("無法連線至伺服器");
  });

  it("keeps the newest site list when an older refresh finishes last", async () => {
    const api = fakeApi();
    const initialRequest = deferred<{
      sites: ReturnType<typeof siteSummary>[];
    }>();
    api.listSites
      .mockReturnValueOnce(initialRequest.promise)
      .mockResolvedValueOnce({ sites: [siteSummary()] });
    const { result } = renderHook(() => useDashboard(api));

    await act(async () => result.current.refresh());
    expect(result.current.sites).toEqual([siteSummary()]);
    initialRequest.resolve({ sites: [] });
    await act(async () => initialRequest.promise);

    expect(result.current.sites).toEqual([siteSummary()]);
    expect(result.current.isLoading).toBe(false);
  });

  it("does not surface an obsolete refresh failure after a newer refresh succeeds", async () => {
    const api = fakeApi();
    const initialRequest = deferred<{
      sites: ReturnType<typeof siteSummary>[];
    }>();
    api.listSites
      .mockReturnValueOnce(initialRequest.promise)
      .mockResolvedValueOnce({ sites: [siteSummary()] });
    const { result } = renderHook(() => useDashboard(api));

    await act(async () => result.current.refresh());
    initialRequest.reject(new TypeError("obsolete failure"));
    await act(async () => initialRequest.promise.catch(() => undefined));

    expect(result.current.sites).toEqual([siteSummary()]);
    expect(result.current.error).toBeNull();
    expect(result.current.isLoading).toBe(false);
  });

  it("returns the created site when the follow-up list refresh fails", async () => {
    const api = fakeApi();
    api.listSites
      .mockResolvedValueOnce({ sites: [] })
      .mockRejectedValueOnce(new TypeError("refresh failed"));
    api.createSite.mockResolvedValue(siteDetail());
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let created: Awaited<ReturnType<typeof result.current.createSite>>;
    await act(async () => {
      created = await result.current.createSite({
        name: "Handbook",
        slug: "handbook",
        artifact: new File(["page"], "index.html"),
      });
    });

    expect(created!).toEqual(siteDetail());
    expect(result.current.createdSite).toEqual(siteDetail());
    expect(result.current.error).toBeNull();
  });

  it("keeps a successful deletion when the follow-up list refresh fails", async () => {
    const api = fakeApi();
    api.listSites
      .mockResolvedValueOnce({ sites: [siteSummary()] })
      .mockRejectedValueOnce(new TypeError("refresh failed"));
    api.deleteSite.mockResolvedValue();
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.sites).toEqual([siteSummary()]));

    let deleted: boolean;
    await act(async () => {
      deleted = await result.current.deleteSite(SITE_ID);
    });

    expect(deleted!).toBe(true);
    expect(result.current.sites).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  it("keeps the dashboard list unchanged when site creation fails", async () => {
    const api = fakeApi();
    const conflict = new ApiError("網址識別字已被使用", 409, "SLUG_CONFLICT", {
      slug: "handbook",
    });
    api.listSites.mockResolvedValue({ sites: [siteSummary()] });
    api.createSite.mockRejectedValue(conflict);
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let created: Awaited<ReturnType<typeof result.current.createSite>>;
    await act(async () => {
      created = await result.current.createSite({
        name: "Another handbook",
        slug: "handbook",
        artifact: new File(["page"], "index.html"),
      });
    });

    expect(created!).toBeNull();
    expect(result.current.sites).toEqual([siteSummary()]);
    expect(result.current.createdSite).toBeNull();
    expect(result.current.error).toEqual({
      message: "網址識別字已被使用",
      originalError: conflict,
    });
  });

  it("does not restore a deleted site from an older in-flight list response", async () => {
    const api = fakeApi();
    const olderRefresh = deferred<{
      sites: ReturnType<typeof siteSummary>[];
    }>();
    api.listSites
      .mockResolvedValueOnce({ sites: [siteSummary()] })
      .mockReturnValueOnce(olderRefresh.promise)
      .mockResolvedValueOnce({ sites: [] });
    api.deleteSite.mockResolvedValue();
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.sites).toEqual([siteSummary()]));

    let refreshResult!: Promise<void>;
    act(() => {
      refreshResult = result.current.refresh();
    });
    await act(async () => result.current.deleteSite(SITE_ID));
    expect(result.current.sites).toEqual([]);

    olderRefresh.resolve({ sites: [siteSummary()] });
    await act(async () => refreshResult);

    expect(result.current.sites).toEqual([]);
    expect(result.current.isLoading).toBe(false);
  });

  it("restores an expired site once and replaces its list entry with the server state", async () => {
    const expiredSite = siteSummary({ lifecycle: expiredLifecycle() });
    const restoredLifecycle = activeLifecycle({
      lastActivityAt: "2026-08-16T09:00:00.000Z",
      expiresAt: "2026-08-30T09:00:00.000Z",
    });
    const restoredDetail = siteDetail({ lifecycle: restoredLifecycle });
    const restoration = deferred<typeof restoredDetail>();
    const api = fakeApi();
    api.listSites.mockResolvedValue({ sites: [expiredSite] });
    api.restore.mockReturnValue(restoration.promise);
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.sites).toEqual([expiredSite]));

    let firstResult!: Promise<boolean>;
    let duplicateResult!: Promise<boolean>;
    act(() => {
      firstResult = result.current.restore(SITE_ID);
      duplicateResult = result.current.restore(SITE_ID);
    });
    expect(result.current.pendingMutation).toEqual({
      kind: "restore",
      siteId: SITE_ID,
    });
    await expect(duplicateResult).resolves.toBe(false);
    restoration.resolve(restoredDetail);
    await act(async () => firstResult);

    expect(result.current.sites).toEqual([
      siteSummary({ lifecycle: restoredLifecycle }),
    ]);
    expect(result.current.pendingMutation).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it("keeps the expired list entry when restore fails", async () => {
    const expiredSite = siteSummary({ lifecycle: expiredLifecycle() });
    const conflict = new ApiError("Site 尚未過期", 409, "SITE_NOT_EXPIRED", {});
    const api = fakeApi();
    api.listSites.mockResolvedValue({ sites: [expiredSite] });
    api.restore.mockRejectedValue(conflict);
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.sites).toEqual([expiredSite]));

    await act(async () => result.current.restore(SITE_ID));

    expect(result.current.sites).toEqual([expiredSite]);
    expect(result.current.error).toEqual({
      message: "Site 尚未過期",
      originalError: conflict,
    });
    expect(result.current.pendingMutation).toBeNull();
  });

  it("does not let an older list response undo a successful restore", async () => {
    const expiredSite = siteSummary({ lifecycle: expiredLifecycle() });
    const restored = siteDetail({
      lifecycle: activeLifecycle({
        lastActivityAt: "2026-08-16T09:00:00.000Z",
        expiresAt: "2026-08-30T09:00:00.000Z",
      }),
    });
    const olderRefresh = deferred<{
      sites: ReturnType<typeof siteSummary>[];
    }>();
    const api = fakeApi();
    api.listSites
      .mockResolvedValueOnce({ sites: [expiredSite] })
      .mockReturnValueOnce(olderRefresh.promise);
    api.restore.mockResolvedValue(restored);
    const { result } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.sites).toEqual([expiredSite]));

    let refreshResult!: Promise<void>;
    act(() => {
      refreshResult = result.current.refresh();
    });
    await act(async () => result.current.restore(SITE_ID));
    olderRefresh.resolve({ sites: [expiredSite] });
    await act(async () => refreshResult);

    expect(result.current.sites[0]?.lifecycle).toEqual(restored.lifecycle);
    expect(result.current.isLoading).toBe(false);
  });

  it("does not apply a restore response after the dashboard owner unmounts", async () => {
    const expiredSite = siteSummary({ lifecycle: expiredLifecycle() });
    const restoration = deferred<ReturnType<typeof siteDetail>>();
    const api = fakeApi();
    api.listSites.mockResolvedValue({ sites: [expiredSite] });
    api.restore.mockReturnValue(restoration.promise);
    const { result, unmount } = renderHook(() => useDashboard(api));
    await waitFor(() => expect(result.current.sites).toEqual([expiredSite]));

    let restoreResult!: Promise<boolean>;
    act(() => {
      restoreResult = result.current.restore(SITE_ID);
    });
    unmount();
    restoration.resolve(siteDetail());

    await expect(restoreResult).resolves.toBe(true);
  });
});

function fakeApi() {
  return {
    listSites: vi.fn<SiteApi["listSites"]>(),
    createSite: vi.fn<SiteApi["createSite"]>(),
    getSite: vi.fn<SiteApi["getSite"]>(),
    publishDeployment: vi.fn<SiteApi["publishDeployment"]>(),
    rollback: vi.fn<SiteApi["rollback"]>(),
    updateRetention: vi.fn<SiteApi["updateRetention"]>(),
    restore: vi.fn<SiteApi["restore"]>(),
    deleteSite: vi.fn<SiteApi["deleteSite"]>(),
  };
}
