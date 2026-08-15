import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  RetentionPolicy,
  SiteDetailResponse,
} from "@static-html-publishing/contracts";

import { siteApi, type SiteApi } from "../api/site-api.js";
import {
  toViewModelError,
  type ViewModelError,
} from "./view-model-error.js";

export type SiteDetailPendingMutation =
  | { kind: "publish" }
  | { kind: "rollback"; deploymentId: string }
  | { kind: "retention" }
  | { kind: "restore" };

export type SiteDetailViewModel = {
  site: SiteDetailResponse | null;
  error: ViewModelError | null;
  isLoading: boolean;
  pendingMutation: SiteDetailPendingMutation | null;
  /** Derived compatibility field until the detail view adopts pendingMutation. */
  isPublishing: boolean;
  /** Derived compatibility field until the detail view adopts pendingMutation. */
  rollingBackDeploymentId: string | null;
  refresh(): Promise<void>;
  publish(artifact: File): Promise<boolean>;
  rollback(deploymentId: string): Promise<boolean>;
  updateRetention(policy: RetentionPolicy): Promise<boolean>;
  restore(): Promise<boolean>;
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
  const [pendingMutation, setPendingMutation] =
    useState<SiteDetailPendingMutation | null>(null);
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
    setPendingMutation(null);
    void refresh();
    return () => {
      owner.isActive = false;
    };
  }, [owner, refresh]);

  const mutate = useCallback(
    async (
      pending: SiteDetailPendingMutation,
      request: () => Promise<SiteDetailResponse>,
    ): Promise<boolean> => {
      if (!owner.isActive || owner.isMutationPending) {
        return false;
      }
      owner.isMutationPending = true;
      const detailRequestId = ++owner.latestDetailRequest;
      const mutationRequestId = ++owner.latestMutationRequest;
      setPendingMutation(pending);
      setError(null);
      try {
        const response = await request();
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
          setPendingMutation(null);
        }
      }
    },
    [owner],
  );

  const publish = useCallback(
    async (artifact: File): Promise<boolean> =>
      mutate({ kind: "publish" }, () =>
        api.publishDeployment(siteId, artifact),
      ),
    [api, mutate, siteId],
  );

  const rollback = useCallback(
    async (deploymentId: string): Promise<boolean> =>
      mutate({ kind: "rollback", deploymentId }, () =>
        api.rollback(siteId, deploymentId),
      ),
    [api, mutate, siteId],
  );

  const updateRetention = useCallback(
    async (policy: RetentionPolicy): Promise<boolean> =>
      mutate({ kind: "retention" }, () =>
        api.updateRetention(siteId, policy),
      ),
    [api, mutate, siteId],
  );

  const restore = useCallback(
    async (): Promise<boolean> =>
      mutate({ kind: "restore" }, () => api.restore(siteId)),
    [api, mutate, siteId],
  );

  return {
    site,
    error,
    isLoading,
    pendingMutation,
    isPublishing: pendingMutation?.kind === "publish",
    rollingBackDeploymentId:
      pendingMutation?.kind === "rollback"
        ? pendingMutation.deploymentId
        : null,
    refresh,
    publish,
    rollback,
    updateRetention,
    restore,
  };
}
