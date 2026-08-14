import { useCallback, useEffect, useMemo, useState } from "react";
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

type SiteDetailOwner = {
  isActive: boolean;
  latestDetailRequest: number;
  latestMutationRequest: number;
  isMutationPending: boolean;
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
  const owner = useMemo<SiteDetailOwner>(
    () => ({
      isActive: false,
      latestDetailRequest: 0,
      latestMutationRequest: 0,
      isMutationPending: false,
    }),
    [api, siteId],
  );

  const refresh = useCallback(async (): Promise<void> => {
    if (!owner.isActive) {
      return;
    }
    const requestId = ++owner.latestDetailRequest;
    setIsLoading(true);
    setError(null);
    try {
      const response = await api.getSite(siteId);
      if (owner.isActive && requestId === owner.latestDetailRequest) {
        setSite(response);
      }
    } catch (requestError: unknown) {
      if (owner.isActive && requestId === owner.latestDetailRequest) {
        setError(toViewModelError(requestError));
      }
    } finally {
      if (owner.isActive && requestId === owner.latestDetailRequest) {
        setIsLoading(false);
      }
    }
  }, [api, owner, siteId]);

  useEffect(() => {
    owner.isActive = true;
    setSite(null);
    setError(null);
    setIsPublishing(false);
    setRollingBackDeploymentId(null);
    void refresh();
    return () => {
      owner.isActive = false;
    };
  }, [owner, refresh]);

  const publish = useCallback(
    async (artifact: File): Promise<boolean> => {
      if (!owner.isActive || owner.isMutationPending) {
        return false;
      }
      owner.isMutationPending = true;
      const detailRequestId = ++owner.latestDetailRequest;
      const mutationRequestId = ++owner.latestMutationRequest;
      setIsPublishing(true);
      setError(null);
      try {
        const response = await api.publishDeployment(siteId, artifact);
        if (
          owner.isActive &&
          detailRequestId === owner.latestDetailRequest &&
          mutationRequestId === owner.latestMutationRequest
        ) {
          setSite(response);
        }
        return true;
      } catch (requestError: unknown) {
        if (
          owner.isActive &&
          detailRequestId === owner.latestDetailRequest &&
          mutationRequestId === owner.latestMutationRequest
        ) {
          setError(toViewModelError(requestError));
        }
        return false;
      } finally {
        if (
          owner.isActive &&
          mutationRequestId === owner.latestMutationRequest
        ) {
          owner.isMutationPending = false;
          setIsPublishing(false);
        }
      }
    },
    [api, owner, siteId],
  );

  const rollback = useCallback(
    async (deploymentId: string): Promise<boolean> => {
      if (!owner.isActive || owner.isMutationPending) {
        return false;
      }
      owner.isMutationPending = true;
      const detailRequestId = ++owner.latestDetailRequest;
      const mutationRequestId = ++owner.latestMutationRequest;
      setRollingBackDeploymentId(deploymentId);
      setError(null);
      try {
        const response = await api.rollback(siteId, deploymentId);
        if (
          owner.isActive &&
          detailRequestId === owner.latestDetailRequest &&
          mutationRequestId === owner.latestMutationRequest
        ) {
          setSite(response);
        }
        return true;
      } catch (requestError: unknown) {
        if (
          owner.isActive &&
          detailRequestId === owner.latestDetailRequest &&
          mutationRequestId === owner.latestMutationRequest
        ) {
          setError(toViewModelError(requestError));
        }
        return false;
      } finally {
        if (
          owner.isActive &&
          mutationRequestId === owner.latestMutationRequest
        ) {
          owner.isMutationPending = false;
          setRollingBackDeploymentId(null);
        }
      }
    },
    [api, owner, siteId],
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
