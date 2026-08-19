import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ApiError, type SiteApi } from "../api/site-api.js";
import {
  FIRST_DEPLOYMENT_ID,
  SECOND_DEPLOYMENT_ID,
  SITE_ID,
  activeLifecycle,
  deferred,
  deployment,
  expiredLifecycle,
  siteDetail,
} from "../test-fixtures.js";
import { useSiteDetail } from "./use-site-detail.js";

describe("useSiteDetail", () => {
  it("loads the site and exposes request errors without discarding it", async () => {
    const api = fakeApi();
    api.getSite
      .mockResolvedValueOnce(siteDetail())
      .mockRejectedValueOnce(new Error("database failed"));
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.site).toEqual(siteDetail()));

    await act(async () => result.current.refresh());

    expect(result.current.site).toEqual(siteDetail());
    expect(result.current.error?.message).toBe("發生未預期的錯誤");
    expect(result.current.isLoading).toBe(false);
  });

  it("publishes once and replaces state with the complete server response", async () => {
    const api = fakeApi();
    const publishing = deferred<ReturnType<typeof siteDetail>>();
    const updated = siteDetail({
      activeDeploymentId: SECOND_DEPLOYMENT_ID,
      deployments: [
        deployment({
          id: SECOND_DEPLOYMENT_ID,
          versionNumber: 2,
          isActive: true,
        }),
        deployment({ isActive: false }),
      ],
    });
    api.getSite.mockResolvedValue(siteDetail());
    api.publishDeployment.mockReturnValue(publishing.promise);
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const artifact = new File(["v2"], "v2.html");

    let firstResult!: Promise<boolean>;
    let duplicateResult!: Promise<boolean>;
    act(() => {
      firstResult = result.current.publish(artifact);
      duplicateResult = result.current.publish(artifact);
    });
    expect(result.current.pendingMutation).toEqual({ kind: "publish" });
    await expect(duplicateResult).resolves.toBe(false);
    publishing.resolve(updated);
    await act(async () => firstResult);

    expect(api.publishDeployment).toHaveBeenCalledTimes(1);
    expect(api.publishDeployment).toHaveBeenCalledWith(
      SITE_ID,
      artifact,
      FIRST_DEPLOYMENT_ID,
    );
    expect(result.current.site).toEqual(updated);
    expect(result.current.pendingMutation).toBeNull();
  });

  it("rolls back using the server-provided active markers", async () => {
    const api = fakeApi();
    const rollback = deferred<ReturnType<typeof siteDetail>>();
    const rolledBack = siteDetail({
      deployments: [
        deployment({
          id: SECOND_DEPLOYMENT_ID,
          versionNumber: 2,
          isActive: false,
        }),
        deployment({ isActive: true }),
      ],
    });
    api.getSite.mockResolvedValue(siteDetail());
    api.rollback.mockReturnValue(rollback.promise);
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let rollbackResult!: Promise<boolean>;
    act(() => {
      rollbackResult = result.current.rollback(FIRST_DEPLOYMENT_ID);
    });
    expect(result.current.pendingMutation).toEqual({
      kind: "rollback",
      deploymentId: FIRST_DEPLOYMENT_ID,
    });
    await expect(
      result.current.publish(new File(["v3"], "v3.html")),
    ).resolves.toBe(false);
    rollback.resolve(rolledBack);
    await act(async () => rollbackResult);

    expect(api.rollback).toHaveBeenCalledWith(SITE_ID, FIRST_DEPLOYMENT_ID);
    expect(result.current.site).toEqual(rolledBack);
    expect(result.current.pendingMutation).toBeNull();
  });

  it("keeps the current detail when publishing fails", async () => {
    const api = fakeApi();
    api.getSite.mockResolvedValue(siteDetail());
    api.publishDeployment.mockRejectedValue(new Error("upload failed"));
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () =>
      result.current.publish(new File(["bad"], "bad.html")),
    );

    expect(result.current.site).toEqual(siteDetail());
    expect(result.current.error?.message).toBe("發生未預期的錯誤");
  });

  it("shows the server conflict while preserving the newer current detail", async () => {
    const api = fakeApi();
    const current = siteDetail();
    api.getSite.mockResolvedValue(current);
    api.publishDeployment.mockRejectedValue(
      new ApiError(
        "This site changed before the deployment was applied",
        409,
        "STALE_DEPLOYMENT",
        {
          expectedActiveDeploymentId: FIRST_DEPLOYMENT_ID,
          actualActiveDeploymentId: SECOND_DEPLOYMENT_ID,
        },
      ),
    );
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.site).toEqual(current));

    await act(async () =>
      result.current.publish(new File(["stale"], "stale.html")),
    );

    expect(result.current.site).toEqual(current);
    expect(result.current.error?.message).toBe(
      "This site changed before the deployment was applied",
    );
  });

  it("ignores a stale detail response after navigating to another site", async () => {
    const api = fakeApi();
    const oldRequest = deferred<ReturnType<typeof siteDetail>>();
    const newSiteId = "49c74efc-85fe-4edf-bba7-f96b13f92eab";
    const newSite = siteDetail({ id: newSiteId, name: "Release Notes" });
    api.getSite
      .mockReturnValueOnce(oldRequest.promise)
      .mockResolvedValueOnce(newSite);
    const { result, rerender } = renderHook(
      ({ siteId }) => useSiteDetail(siteId, api),
      { initialProps: { siteId: SITE_ID } },
    );

    rerender({ siteId: newSiteId });
    await waitFor(() => expect(result.current.site).toEqual(newSite));
    oldRequest.resolve(siteDetail());
    await act(async () => oldRequest.promise);

    expect(result.current.site).toEqual(newSite);
    expect(result.current.isLoading).toBe(false);
  });

  it("keeps the current detail when rollback fails", async () => {
    const api = fakeApi();
    api.getSite.mockResolvedValue(siteDetail());
    api.rollback.mockRejectedValue(new Error("deployment missing"));
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => result.current.rollback(FIRST_DEPLOYMENT_ID));

    expect(result.current.site).toEqual(siteDetail());
    expect(result.current.error?.message).toBe("發生未預期的錯誤");
    expect(result.current.pendingMutation).toBeNull();
  });

  it("does not apply a publish response after navigating to another site", async () => {
    const api = fakeApi();
    const publishing = deferred<ReturnType<typeof siteDetail>>();
    const newSiteId = "49c74efc-85fe-4edf-bba7-f96b13f92eab";
    const newSite = siteDetail({ id: newSiteId, name: "Release Notes" });
    const oldPublishedSite = siteDetail({ name: "Published old site" });
    api.getSite
      .mockResolvedValueOnce(siteDetail())
      .mockResolvedValueOnce(newSite);
    api.publishDeployment.mockReturnValue(publishing.promise);
    const { result, rerender } = renderHook(
      ({ siteId }) => useSiteDetail(siteId, api),
      { initialProps: { siteId: SITE_ID } },
    );
    await waitFor(() => expect(result.current.site).toEqual(siteDetail()));

    let publishResult!: Promise<boolean>;
    act(() => {
      publishResult = result.current.publish(new File(["v2"], "v2.html"));
    });
    rerender({ siteId: newSiteId });
    await waitFor(() => expect(result.current.site).toEqual(newSite));
    publishing.resolve(oldPublishedSite);
    await act(async () => publishResult);

    expect(result.current.site).toEqual(newSite);
    expect(result.current.pendingMutation).toBeNull();
  });

  it("allows the new site to publish while the previous site's publish is pending", async () => {
    const api = fakeApi();
    const oldPublishing = deferred<ReturnType<typeof siteDetail>>();
    const newSiteId = "49c74efc-85fe-4edf-bba7-f96b13f92eab";
    const newSite = siteDetail({ id: newSiteId, name: "Release Notes" });
    const newPublishedSite = siteDetail({
      id: newSiteId,
      name: "Published release notes",
    });
    api.getSite
      .mockResolvedValueOnce(siteDetail())
      .mockResolvedValueOnce(newSite);
    api.publishDeployment
      .mockReturnValueOnce(oldPublishing.promise)
      .mockResolvedValueOnce(newPublishedSite);
    const { result, rerender } = renderHook(
      ({ siteId }) => useSiteDetail(siteId, api),
      { initialProps: { siteId: SITE_ID } },
    );
    await waitFor(() => expect(result.current.site).toEqual(siteDetail()));

    let oldPublishResult!: Promise<boolean>;
    act(() => {
      oldPublishResult = result.current.publish(
        new File(["old v2"], "old-v2.html"),
      );
    });
    rerender({ siteId: newSiteId });
    await waitFor(() => expect(result.current.site).toEqual(newSite));

    await act(async () =>
      result.current.publish(new File(["new v2"], "new-v2.html")),
    );
    expect(result.current.site).toEqual(newPublishedSite);

    oldPublishing.resolve(siteDetail({ name: "Published old site" }));
    await act(async () => oldPublishResult);

    expect(result.current.site).toEqual(newPublishedSite);
    expect(result.current.pendingMutation).toBeNull();
  });

  it("does not apply a rollback response after navigating to another site", async () => {
    const api = fakeApi();
    const rollingBack = deferred<ReturnType<typeof siteDetail>>();
    const newSiteId = "49c74efc-85fe-4edf-bba7-f96b13f92eab";
    const newSite = siteDetail({ id: newSiteId, name: "Release Notes" });
    const oldRolledBackSite = siteDetail({ name: "Rolled back old site" });
    api.getSite
      .mockResolvedValueOnce(siteDetail())
      .mockResolvedValueOnce(newSite);
    api.rollback.mockReturnValue(rollingBack.promise);
    const { result, rerender } = renderHook(
      ({ siteId }) => useSiteDetail(siteId, api),
      { initialProps: { siteId: SITE_ID } },
    );
    await waitFor(() => expect(result.current.site).toEqual(siteDetail()));

    let rollbackResult!: Promise<boolean>;
    act(() => {
      rollbackResult = result.current.rollback(FIRST_DEPLOYMENT_ID);
    });
    rerender({ siteId: newSiteId });
    await waitFor(() => expect(result.current.site).toEqual(newSite));
    rollingBack.resolve(oldRolledBackSite);
    await act(async () => rollbackResult);

    expect(result.current.site).toEqual(newSite);
    expect(result.current.pendingMutation).toBeNull();
  });

  it("does not let an older detail request overwrite a successful publish", async () => {
    const api = fakeApi();
    const olderRefresh = deferred<ReturnType<typeof siteDetail>>();
    const published = siteDetail({
      activeDeploymentId: SECOND_DEPLOYMENT_ID,
      deployments: [
        deployment({
          id: SECOND_DEPLOYMENT_ID,
          versionNumber: 2,
          isActive: true,
        }),
        deployment({ isActive: false }),
      ],
    });
    api.getSite
      .mockResolvedValueOnce(siteDetail())
      .mockReturnValueOnce(olderRefresh.promise);
    api.publishDeployment.mockResolvedValue(published);
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.site).toEqual(siteDetail()));

    let refreshResult!: Promise<void>;
    act(() => {
      refreshResult = result.current.refresh();
    });
    await act(async () => result.current.publish(new File(["v2"], "v2.html")));
    expect(result.current.site).toEqual(published);

    olderRefresh.resolve(siteDetail());
    await act(async () => refreshResult);

    expect(result.current.site).toEqual(published);
  });

  it("does not let an older detail request overwrite a successful rollback", async () => {
    const api = fakeApi();
    const olderRefresh = deferred<ReturnType<typeof siteDetail>>();
    const rolledBack = siteDetail({
      activeDeploymentId: FIRST_DEPLOYMENT_ID,
      deployments: [
        deployment({
          id: SECOND_DEPLOYMENT_ID,
          versionNumber: 2,
          isActive: false,
        }),
        deployment({ isActive: true }),
      ],
    });
    api.getSite
      .mockResolvedValueOnce(siteDetail())
      .mockReturnValueOnce(olderRefresh.promise);
    api.rollback.mockResolvedValue(rolledBack);
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.site).toEqual(siteDetail()));

    let refreshResult!: Promise<void>;
    act(() => {
      refreshResult = result.current.refresh();
    });
    await act(async () => result.current.rollback(FIRST_DEPLOYMENT_ID));
    expect(result.current.site).toEqual(rolledBack);

    olderRefresh.resolve(siteDetail());
    await act(async () => refreshResult);

    expect(result.current.site).toEqual(rolledBack);
  });

  it("updates retention and replaces the detail with the exact server response", async () => {
    const api = fakeApi();
    const update = deferred<ReturnType<typeof siteDetail>>();
    const updated = siteDetail({
      retention: { mode: "finite", days: 30 },
      lifecycle: activeLifecycle({
        lastActivityAt: "2026-08-16T09:00:00.000Z",
        expiresAt: "2026-09-15T09:00:00.000Z",
      }),
    });
    api.getSite.mockResolvedValue(siteDetail());
    api.updateRetention.mockReturnValue(update.promise);
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.site).toEqual(siteDetail()));

    let updateResult!: Promise<boolean>;
    act(() => {
      updateResult = result.current.updateRetention({
        mode: "finite",
        days: 30,
      });
    });
    expect(result.current.pendingMutation).toEqual({ kind: "retention" });
    update.resolve(updated);
    await act(async () => updateResult);

    expect(result.current.site).toEqual(updated);
    expect(result.current.pendingMutation).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it("restores an expired detail without deriving a second lifecycle state", async () => {
    const expired = siteDetail({ lifecycle: expiredLifecycle() });
    const restored = siteDetail({
      lifecycle: activeLifecycle({
        lastActivityAt: "2026-08-16T09:00:00.000Z",
        expiresAt: "2026-08-30T09:00:00.000Z",
      }),
    });
    const restoration = deferred<typeof restored>();
    const api = fakeApi();
    api.getSite.mockResolvedValue(expired);
    api.restore.mockReturnValue(restoration.promise);
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.site).toEqual(expired));

    let restoreResult!: Promise<boolean>;
    act(() => {
      restoreResult = result.current.restore();
    });
    expect(result.current.pendingMutation).toEqual({ kind: "restore" });
    restoration.resolve(restored);
    await act(async () => restoreResult);

    expect(result.current.site).toEqual(restored);
    expect(result.current.site?.lifecycle.status).toBe("active");
    expect(result.current.pendingMutation).toBeNull();
  });

  it("prevents every other mutation while a retention update is pending", async () => {
    const api = fakeApi();
    const update = deferred<ReturnType<typeof siteDetail>>();
    api.getSite.mockResolvedValue(siteDetail());
    api.updateRetention.mockReturnValue(update.promise);
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.site).toEqual(siteDetail()));

    let updateResult!: Promise<boolean>;
    act(() => {
      updateResult = result.current.updateRetention({ mode: "forever" });
    });
    const blockedResults = await Promise.all([
      result.current.publish(new File(["v2"], "v2.html")),
      result.current.rollback(FIRST_DEPLOYMENT_ID),
      result.current.restore(),
      result.current.updateRetention({ mode: "finite", days: 7 }),
    ]);

    expect(blockedResults).toEqual([false, false, false, false]);
    expect(result.current.pendingMutation).toEqual({ kind: "retention" });
    update.resolve(
      siteDetail({
        retention: { mode: "forever" },
        lifecycle: activeLifecycle({ expiresAt: null }),
      }),
    );
    await act(async () => updateResult);
    expect(result.current.pendingMutation).toBeNull();
  });

  it("keeps the prior detail and surfaces the API error when restore fails", async () => {
    const expired = siteDetail({ lifecycle: expiredLifecycle() });
    const restoreError = new Error("restore failed");
    const api = fakeApi();
    api.getSite.mockResolvedValue(expired);
    api.restore.mockRejectedValue(restoreError);
    const { result } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.site).toEqual(expired));

    const restored = await act(async () => result.current.restore());

    expect(restored).toBe(false);
    expect(result.current.site).toEqual(expired);
    expect(result.current.error).toEqual({
      message: "發生未預期的錯誤",
      originalError: restoreError,
    });
    expect(result.current.pendingMutation).toBeNull();
  });

  it("does not apply a restore response after navigating to another site", async () => {
    const expired = siteDetail({ lifecycle: expiredLifecycle() });
    const restoration = deferred<ReturnType<typeof siteDetail>>();
    const newSiteId = "49c74efc-85fe-4edf-bba7-f96b13f92eab";
    const newSite = siteDetail({ id: newSiteId, name: "Release Notes" });
    const api = fakeApi();
    api.getSite.mockResolvedValueOnce(expired).mockResolvedValueOnce(newSite);
    api.restore.mockReturnValue(restoration.promise);
    const { result, rerender } = renderHook(
      ({ siteId }) => useSiteDetail(siteId, api),
      { initialProps: { siteId: SITE_ID } },
    );
    await waitFor(() => expect(result.current.site).toEqual(expired));

    let restoreResult!: Promise<boolean>;
    act(() => {
      restoreResult = result.current.restore();
    });
    rerender({ siteId: newSiteId });
    await waitFor(() => expect(result.current.site).toEqual(newSite));
    restoration.resolve(siteDetail());
    await act(async () => restoreResult);

    expect(result.current.site).toEqual(newSite);
    expect(result.current.pendingMutation).toBeNull();
  });

  it("does not apply a retention response after unmount", async () => {
    const update = deferred<ReturnType<typeof siteDetail>>();
    const api = fakeApi();
    api.getSite.mockResolvedValue(siteDetail());
    api.updateRetention.mockReturnValue(update.promise);
    const { result, unmount } = renderHook(() => useSiteDetail(SITE_ID, api));
    await waitFor(() => expect(result.current.site).toEqual(siteDetail()));

    let updateResult!: Promise<boolean>;
    act(() => {
      updateResult = result.current.updateRetention({
        mode: "finite",
        days: 30,
      });
    });
    unmount();
    update.resolve(siteDetail({ retention: { mode: "finite", days: 30 } }));

    await expect(updateResult).resolves.toBe(true);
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
