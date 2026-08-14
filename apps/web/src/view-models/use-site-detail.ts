import { useCallback, useEffect, useRef, useState } from "react";
import type { SiteDetailResponse } from "@static-html-publishing/contracts";

import { siteApi, type SiteApi } from "../api/site-api.js";
import {
  toViewModelError,
  type ViewModelError,
} from "./view-model-error.js";

export type SiteDetailViewModel = {
  site: SiteDetailResponse | null;
  error: ViewModelError | null;
  isLoading: boolean;
  isPublishing: boolean;
  rollingBackDeploymentId: string | null;
  refresh(): Promise<void>;
  publish(artifact: File): Promise<boolean>;
  rollback(deploymentId: string): Promise<boolean>;
};

export function useSiteDetail(
  siteId: string,
  api: SiteApi = siteApi,
): SiteDetailViewModel {
  const [site, setSite] = useState<SiteDetailResponse | null>(null);
  const [error, setError] = useState<ViewModelError | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isPublishing, setIsPublishing] = useState(false);
  const [rollingBackDeploymentId, setRollingBackDeploymentId] = useState<
    string | null
  >(null);
  const latestDetailRequest = useRef(0);
  const latestMutationRequest = useRef(0);
  const isMutationPending = useRef(false);
  const activeSiteId = useRef(siteId);

  if (activeSiteId.current !== siteId) {
    activeSiteId.current = siteId;
    latestDetailRequest.current += 1;
    latestMutationRequest.current += 1;
    isMutationPending.current = false;
  }

  const refresh = useCallback(async (): Promise<void> => {
    const requestId = ++latestDetailRequest.current;
    setIsLoading(true);
    setError(null);
    try {
      const response = await api.getSite(siteId);
      if (requestId === latestDetailRequest.current) {
        setSite(response);
      }
    } catch (requestError: unknown) {
      if (requestId === latestDetailRequest.current) {
        setError(toViewModelError(requestError));
      }
    } finally {
      if (requestId === latestDetailRequest.current) {
        setIsLoading(false);
      }
    }
  }, [api, siteId]);

  useEffect(() => {
    setSite(null);
    setError(null);
    setIsPublishing(false);
    setRollingBackDeploymentId(null);
    void refresh();
  }, [refresh]);

  const publish = useCallback(
    async (artifact: File): Promise<boolean> => {
      if (isMutationPending.current) {
        return false;
      }
      isMutationPending.current = true;
      const detailRequestId = ++latestDetailRequest.current;
      const mutationRequestId = ++latestMutationRequest.current;
      setIsPublishing(true);
      setError(null);
      try {
        const response = await api.publishDeployment(siteId, artifact);
        if (
          detailRequestId === latestDetailRequest.current &&
          mutationRequestId === latestMutationRequest.current
        ) {
          setSite(response);
        }
        return true;
      } catch (requestError: unknown) {
        if (
          detailRequestId === latestDetailRequest.current &&
          mutationRequestId === latestMutationRequest.current
        ) {
          setError(toViewModelError(requestError));
        }
        return false;
      } finally {
        if (mutationRequestId === latestMutationRequest.current) {
          isMutationPending.current = false;
          setIsPublishing(false);
        }
      }
    },
    [api, siteId],
  );

  const rollback = useCallback(
    async (deploymentId: string): Promise<boolean> => {
      if (isMutationPending.current) {
        return false;
      }
      isMutationPending.current = true;
      const detailRequestId = ++latestDetailRequest.current;
      const mutationRequestId = ++latestMutationRequest.current;
      setRollingBackDeploymentId(deploymentId);
      setError(null);
      try {
        const response = await api.rollback(siteId, deploymentId);
        if (
          detailRequestId === latestDetailRequest.current &&
          mutationRequestId === latestMutationRequest.current
        ) {
          setSite(response);
        }
        return true;
      } catch (requestError: unknown) {
        if (
          detailRequestId === latestDetailRequest.current &&
          mutationRequestId === latestMutationRequest.current
        ) {
          setError(toViewModelError(requestError));
        }
        return false;
      } finally {
        if (mutationRequestId === latestMutationRequest.current) {
          isMutationPending.current = false;
          setRollingBackDeploymentId(null);
        }
      }
    },
    [api, siteId],
  );

  return {
    site,
    error,
    isLoading,
    isPublishing,
    rollingBackDeploymentId,
    refresh,
    publish,
    rollback,
  };
}
