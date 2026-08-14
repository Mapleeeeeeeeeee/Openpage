import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ApiError, type SiteApi } from "../api/site-api.js";
import {
  SITE_ID,
  deferred,
  siteDetail,
  siteSummary,
} from "../test-fixtures.js";
import { useDashboard } from "./use-dashboard.js";

describe("useDashboard", () => {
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
    expect(result.current.isCreating).toBe(true);
    await expect(duplicateResult).resolves.toBeNull();
    creation.resolve(siteDetail());
    await act(async () => firstResult);

    expect(api.createSite).toHaveBeenCalledTimes(1);
    expect(api.listSites).toHaveBeenCalledTimes(2);
    expect(result.current.createdSite).toEqual(siteDetail());
    expect(result.current.sites).toEqual([siteSummary()]);
    expect(result.current.isCreating).toBe(false);
  });

  it("keeps the response-format message and original error", async () => {
    const api = fakeApi();
    const parseCause = new Error("invalid response shape");
    const apiError = new ApiError(
      "伺服器回應格式不正確",
      200,
      null,
      null,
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
    expect(result.current.deletingSiteId).toBe(SITE_ID);
    await expect(duplicateResult).resolves.toBe(false);
    deletion.resolve();
    await act(async () => firstResult);

    expect(api.deleteSite).toHaveBeenCalledTimes(1);
    expect(result.current.sites).toEqual([]);
    expect(result.current.deletingSiteId).toBeNull();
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
    const initialRequest = deferred<{ sites: ReturnType<typeof siteSummary>[] }>();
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
    const initialRequest = deferred<{ sites: ReturnType<typeof siteSummary>[] }>();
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
    const conflict = new ApiError(
      "網址識別字已被使用",
      409,
      "SLUG_CONFLICT",
      { slug: "handbook" },
    );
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
    const olderRefresh = deferred<{ sites: ReturnType<typeof siteSummary>[] }>();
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
});

function fakeApi() {
  return {
    listSites: vi.fn<SiteApi["listSites"]>(),
    createSite: vi.fn<SiteApi["createSite"]>(),
    getSite: vi.fn<SiteApi["getSite"]>(),
    publishDeployment: vi.fn<SiteApi["publishDeployment"]>(),
    rollback: vi.fn<SiteApi["rollback"]>(),
    deleteSite: vi.fn<SiteApi["deleteSite"]>(),
  };
}
