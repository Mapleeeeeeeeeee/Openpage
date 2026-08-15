import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  SiteDetailResponse,
  SiteSummaryResponse,
} from "@static-html-publishing/contracts";

import {
  siteApi,
  type CreateSiteRequest,
  type SiteApi,
} from "../api/site-api.js";
import {
  toViewModelError,
  type ViewModelError,
} from "./view-model-error.js";

export type DashboardViewModel = {
  sites: SiteSummaryResponse[];
  createdSite: SiteDetailResponse | null;
  error: ViewModelError | null;
  isLoading: boolean;
  pendingMutation: DashboardPendingMutation | null;
  refresh(): Promise<void>;
  createSite(input: CreateSiteRequest): Promise<SiteDetailResponse | null>;
  deleteSite(siteId: string): Promise<boolean>;
  restore(siteId: string): Promise<boolean>;
};

export type DashboardPendingMutation =
  | { kind: "create" }
  | { kind: "delete"; siteId: string }
  | { kind: "restore"; siteId: string };

type DashboardOwner = {
  isActive: boolean;
  latestListRequest: number;
  isMutationPending: boolean;
};

export function useDashboard(api: SiteApi = siteApi): DashboardViewModel {
  const [sites, setSites] = useState<SiteSummaryResponse[]>([]);
  const [createdSite, setCreatedSite] = useState<SiteDetailResponse | null>(null);
  const [error, setError] = useState<ViewModelError | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [pendingMutation, setPendingMutation] =
    useState<DashboardPendingMutation | null>(null);
  const owner = useMemo<DashboardOwner>(
    () => ({
      isActive: false,
      latestListRequest: 0,
      isMutationPending: false,
    }),
    [api],
  );

  const refreshSites = useCallback(
    async (surfaceError: boolean): Promise<void> => {
      if (!owner.isActive) {
        return;
      }
      const requestId = ++owner.latestListRequest;
      setIsLoading(true);
      setError(null);
      try {
        const response = await api.listSites();
        if (owner.isActive && requestId === owner.latestListRequest) {
          setSites(response.sites);
        }
      } catch (requestError: unknown) {
        if (
          owner.isActive &&
          surfaceError &&
          requestId === owner.latestListRequest
        ) {
          setError(toViewModelError(requestError));
        }
      } finally {
        if (owner.isActive && requestId === owner.latestListRequest) {
          setIsLoading(false);
        }
      }
    },
    [api, owner],
  );

  const refresh = useCallback(async (): Promise<void> => {
    await refreshSites(true);
  }, [refreshSites]);

  useEffect(() => {
    owner.isActive = true;
    void refresh();
    return () => {
      owner.isActive = false;
    };
  }, [owner, refresh]);

  const createSite = useCallback(
    async (input: CreateSiteRequest): Promise<SiteDetailResponse | null> => {
      if (!owner.isActive || owner.isMutationPending) {
        return null;
      }
      owner.isMutationPending = true;
      setPendingMutation({ kind: "create" });
      setError(null);
      try {
        const site = await api.createSite(input);
        if (owner.isActive) {
          setCreatedSite(site);
          await refreshSites(false);
        }
        return site;
      } catch (requestError: unknown) {
        if (owner.isActive) {
          setError(toViewModelError(requestError));
        }
        return null;
      } finally {
        owner.isMutationPending = false;
        if (owner.isActive) {
          setPendingMutation(null);
        }
      }
    },
    [api, owner, refreshSites],
  );

  const deleteSite = useCallback(
    async (siteId: string): Promise<boolean> => {
      if (!owner.isActive || owner.isMutationPending) {
        return false;
      }
      owner.isMutationPending = true;
      setPendingMutation({ kind: "delete", siteId });
      setError(null);
      try {
        await api.deleteSite(siteId);
        if (owner.isActive) {
          setSites((currentSites) =>
            currentSites.filter((site) => site.id !== siteId),
          );
          await refreshSites(false);
        }
        return true;
      } catch (requestError: unknown) {
        if (owner.isActive) {
          setError(toViewModelError(requestError));
        }
        return false;
      } finally {
        owner.isMutationPending = false;
        if (owner.isActive) {
          setPendingMutation(null);
        }
      }
    },
    [api, owner, refreshSites],
  );

  const restore = useCallback(
    async (siteId: string): Promise<boolean> => {
      if (!owner.isActive || owner.isMutationPending) {
        return false;
      }
      owner.isMutationPending = true;
      setPendingMutation({ kind: "restore", siteId });
      setError(null);
      try {
        const restoredSite = await api.restore(siteId);
        if (owner.isActive) {
          ++owner.latestListRequest;
          setIsLoading(false);
          setSites((currentSites) =>
            currentSites.map((site) =>
              site.id === siteId ? toSiteSummary(restoredSite) : site,
            ),
          );
        }
        return true;
      } catch (requestError: unknown) {
        if (owner.isActive) {
          setError(toViewModelError(requestError));
        }
        return false;
      } finally {
        owner.isMutationPending = false;
        if (owner.isActive) {
          setPendingMutation(null);
        }
      }
    },
    [api, owner],
  );

  return {
    sites,
    createdSite,
    error,
    isLoading,
    pendingMutation,
    refresh,
    createSite,
    deleteSite,
    restore,
  };
}

function toSiteSummary(site: SiteDetailResponse): SiteSummaryResponse {
  const { deployments: _deployments, ...summary } = site;
  return summary;
}
