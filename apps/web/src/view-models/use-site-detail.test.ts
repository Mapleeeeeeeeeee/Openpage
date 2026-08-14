import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { SiteApi } from "../api/site-api.js";
import {
  FIRST_DEPLOYMENT_ID,
  SECOND_DEPLOYMENT_ID,
  SITE_ID,
  deferred,
  deployment,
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
    expect(result.current.isPublishing).toBe(true);
    await expect(duplicateResult).resolves.toBe(false);
    publishing.resolve(updated);
    await act(async () => firstResult);

    expect(api.publishDeployment).toHaveBeenCalledTimes(1);
    expect(result.current.site).toEqual(updated);
    expect(result.current.isPublishing).toBe(false);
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
    expect(result.current.rollingBackDeploymentId).toBe(FIRST_DEPLOYMENT_ID);
    await expect(result.current.publish(new File(["v3"], "v3.html"))).resolves.toBe(
      false,
    );
    rollback.resolve(rolledBack);
    await act(async () => rollbackResult);

    expect(api.rollback).toHaveBeenCalledWith(SITE_ID, FIRST_DEPLOYMENT_ID);
    expect(result.current.site).toEqual(rolledBack);
    expect(result.current.rollingBackDeploymentId).toBeNull();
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
    expect(result.current.rollingBackDeploymentId).toBeNull();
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
    expect(result.current.isPublishing).toBe(false);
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
    expect(result.current.isPublishing).toBe(false);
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
    expect(result.current.rollingBackDeploymentId).toBeNull();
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
    await act(async () =>
      result.current.publish(new File(["v2"], "v2.html")),
    );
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
