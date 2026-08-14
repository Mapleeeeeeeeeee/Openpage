import { useCallback, useEffect, useRef, useState } from "react";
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
  isCreating: boolean;
  deletingSiteId: string | null;
  refresh(): Promise<void>;
  createSite(input: CreateSiteRequest): Promise<SiteDetailResponse | null>;
  deleteSite(siteId: string): Promise<boolean>;
};

export function useDashboard(api: SiteApi = siteApi): DashboardViewModel {
  const [sites, setSites] = useState<SiteSummaryResponse[]>([]);
  const [createdSite, setCreatedSite] = useState<SiteDetailResponse | null>(null);
  const [error, setError] = useState<ViewModelError | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isCreating, setIsCreating] = useState(false);
  const [deletingSiteId, setDeletingSiteId] = useState<string | null>(null);
  const latestListRequest = useRef(0);
  const isCreatePending = useRef(false);
  const isDeletePending = useRef(false);

  const refreshSites = useCallback(
    async (surfaceError: boolean): Promise<void> => {
      const requestId = ++latestListRequest.current;
      setIsLoading(true);
      setError(null);
      try {
        const response = await api.listSites();
        if (requestId === latestListRequest.current) {
          setSites(response.sites);
        }
      } catch (requestError: unknown) {
        if (surfaceError && requestId === latestListRequest.current) {
          setError(toViewModelError(requestError));
        }
      } finally {
        if (requestId === latestListRequest.current) {
          setIsLoading(false);
        }
      }
    },
    [api],
  );

  const refresh = useCallback(async (): Promise<void> => {
    await refreshSites(true);
  }, [refreshSites]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const createSite = useCallback(
    async (input: CreateSiteRequest): Promise<SiteDetailResponse | null> => {
      if (isCreatePending.current) {
        return null;
      }
      isCreatePending.current = true;
      setIsCreating(true);
      setError(null);
      try {
        const site = await api.createSite(input);
        setCreatedSite(site);
        await refreshSites(false);
        return site;
      } catch (requestError: unknown) {
        setError(toViewModelError(requestError));
        return null;
      } finally {
        isCreatePending.current = false;
        setIsCreating(false);
      }
    },
    [api, refreshSites],
  );

  const deleteSite = useCallback(
    async (siteId: string): Promise<boolean> => {
      if (isDeletePending.current) {
        return false;
      }
      isDeletePending.current = true;
      setDeletingSiteId(siteId);
      setError(null);
      try {
        await api.deleteSite(siteId);
        setSites((currentSites) =>
          currentSites.filter((site) => site.id !== siteId),
        );
        await refreshSites(false);
        return true;
      } catch (requestError: unknown) {
        setError(toViewModelError(requestError));
        return false;
      } finally {
        isDeletePending.current = false;
        setDeletingSiteId(null);
      }
    },
    [api, refreshSites],
  );

  return {
    sites,
    createdSite,
    error,
    isLoading,
    isCreating,
    deletingSiteId,
    refresh,
    createSite,
    deleteSite,
  };
}
