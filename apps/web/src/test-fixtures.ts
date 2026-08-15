import type {
  DeploymentResponse,
  SiteDetailResponse,
  SiteSummaryResponse,
} from "@static-html-publishing/contracts";

export const SITE_ID = "2676c1d6-77b6-4df8-8dd2-11af0a3168ea";
export const FIRST_DEPLOYMENT_ID = "9ce79c34-3dd2-41e2-9dea-5a1742bf3e99";
export const SECOND_DEPLOYMENT_ID = "c37cd490-55a5-4637-9025-24e367bdb599";

export function deployment(
  overrides: Partial<DeploymentResponse> = {},
): DeploymentResponse {
  return {
    id: FIRST_DEPLOYMENT_ID,
    versionNumber: 1,
    sourceKind: "html",
    sourceFilename: "index.html",
    fileCount: 1,
    totalBytes: 42,
    createdAt: "2026-08-14T08:30:00.000Z",
    isActive: true,
    ...overrides,
  };
}

export function siteSummary(
  overrides: Partial<SiteSummaryResponse> = {},
): SiteSummaryResponse {
  return {
    id: SITE_ID,
    name: "Handbook",
    slug: "handbook",
    isSystem: false,
    artifactUrl: "http://127.0.0.1:3001/s/handbook/",
    activeDeploymentId: FIRST_DEPLOYMENT_ID,
    createdAt: "2026-08-14T08:30:00.000Z",
    updatedAt: "2026-08-14T08:30:00.000Z",
    ...overrides,
  };
}

export function siteDetail(
  overrides: Partial<SiteDetailResponse> = {},
): SiteDetailResponse {
  return {
    ...siteSummary(),
    deployments: [deployment()],
    ...overrides,
  };
}

export function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
} {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}
