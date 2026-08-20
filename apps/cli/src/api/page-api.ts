import {
  createDeployment as generatedCreateDeployment,
  createSite as generatedCreateSite,
  deleteSite as generatedDeleteSite,
  getSite as generatedGetSite,
  getSiteBySlug as generatedGetSiteBySlug,
  listSites as generatedListSites,
  restoreSite as generatedRestoreSite,
  rollbackSite as generatedRollbackSite,
  updateSiteRetention as generatedUpdateSiteRetention,
} from "@static-html-publishing/api-client";
import {
  createDeploymentRoute,
  createSiteRoute,
  deleteSiteRoute,
  errorStatusForRoute,
  getSiteBySlugRoute,
  getSiteRoute,
  listSitesRoute,
  restoreSiteRoute,
  responseSchemaForStatus,
  rollbackSiteRoute,
  siteDetailResponseSchema,
  siteListResponseSchema,
  updateSiteRetentionRoute,
  type ErrorResponse,
  type ManagementRouteContract,
  type RetentionPolicy,
  type SiteDetailResponse,
  type SiteListResponse,
} from "@static-html-publishing/contracts";

import { CliError } from "../cli-error.js";
import type { SiteTarget } from "../targets/site-target.js";
import type { CredentialProvider } from "./credential-provider.js";
import {
  ARTIFACT_UPLOAD_TIMEOUT_MS,
  MANAGEMENT_REQUEST_TIMEOUT_MS,
  runWithTimeout,
} from "./request-timeout.js";

export type FetchTransport = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export type CreateSiteInput = {
  artifact: File;
  name?: string;
  label?: string;
  retention?: RetentionPolicy;
};

export type CreateDeploymentInput = {
  artifact: File;
  expectedActiveDeploymentId: string;
  label?: string;
  force: boolean;
};

export interface PageApi {
  listSites(): Promise<SiteListResponse>;
  createSite(input: CreateSiteInput): Promise<SiteDetailResponse>;
  resolveSite(target: SiteTarget): Promise<SiteDetailResponse>;
  createDeployment(
    siteId: string,
    input: CreateDeploymentInput,
  ): Promise<SiteDetailResponse>;
  rollback(siteId: string, deploymentId: string): Promise<SiteDetailResponse>;
  updateRetention(
    siteId: string,
    retention: RetentionPolicy,
  ): Promise<SiteDetailResponse>;
  restore(siteId: string): Promise<SiteDetailResponse>;
  deleteSite(siteId: string): Promise<void>;
}

type ResponseSchema<T> = {
  safeParse(
    input: unknown,
  ): { success: true; data: T } | { success: false; error: unknown };
};

type GeneratedResponse = { status: number; data: unknown };
type GeneratedOperation = (
  fetchTransport: typeof globalThis.fetch,
) => Promise<GeneratedResponse>;

export type PageApiClientOptions = {
  apiUrl: string;
  credentialProvider: CredentialProvider;
  signal: AbortSignal;
  fetchTransport?: FetchTransport;
};

export class PageApiClient implements PageApi {
  readonly #apiUrl: string;
  readonly #credentialProvider: CredentialProvider;
  readonly #signal: AbortSignal;
  readonly #fetch: FetchTransport;

  constructor(options: PageApiClientOptions) {
    this.#apiUrl = options.apiUrl.replace(/\/+$/u, "");
    this.#credentialProvider = options.credentialProvider;
    this.#signal = options.signal;
    this.#fetch = (options.fetchTransport ?? globalThis.fetch).bind(globalThis);
  }

  async listSites(): Promise<SiteListResponse> {
    return this.#request(
      listSitesRoute,
      siteListResponseSchema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      (options, fetchTransport) => generatedListSites(options, fetchTransport),
    );
  }

  async createSite(input: CreateSiteInput): Promise<SiteDetailResponse> {
    const retentionFields =
      input.retention?.mode === "finite"
        ? { retentionDays: String(input.retention.days) }
        : input.retention?.mode === "forever"
          ? { forever: "true" as const }
          : {};
    return this.#request(
      createSiteRoute,
      siteDetailResponseSchema,
      ARTIFACT_UPLOAD_TIMEOUT_MS,
      (options, fetchTransport) =>
        generatedCreateSite(
          {
            artifact: input.artifact,
            ...(input.name === undefined ? {} : { name: input.name }),
            ...(input.label === undefined ? {} : { label: input.label }),
            ...retentionFields,
          },
          options,
          fetchTransport,
        ),
    );
  }

  async resolveSite(target: SiteTarget): Promise<SiteDetailResponse> {
    if (target.kind === "site-id") {
      const site = await this.#request(
        getSiteRoute,
        siteDetailResponseSchema,
        MANAGEMENT_REQUEST_TIMEOUT_MS,
        (options, fetchTransport) =>
          generatedGetSite(target.siteId, options, fetchTransport),
      );
      if (site.id !== target.siteId) {
        throw malformedResponse(
          getSiteRoute.success.status,
          new Error("Site response does not identify the requested Site ID"),
        );
      }
      return site;
    }

    const site = await this.#request(
      getSiteBySlugRoute,
      siteDetailResponseSchema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      (options, fetchTransport) =>
        generatedGetSiteBySlug(target.slug, options, fetchTransport),
    );
    assertCanonicalUrlTarget(site, target);
    return site;
  }

  async createDeployment(
    siteId: string,
    input: CreateDeploymentInput,
  ): Promise<SiteDetailResponse> {
    return this.#request(
      createDeploymentRoute,
      siteDetailResponseSchema,
      ARTIFACT_UPLOAD_TIMEOUT_MS,
      (options, fetchTransport) =>
        generatedCreateDeployment(
          siteId,
          {
            artifact: input.artifact,
            expectedActiveDeploymentId: input.expectedActiveDeploymentId,
            ...(input.label === undefined ? {} : { label: input.label }),
            ...(input.force ? { force: "true" as const } : {}),
          },
          options,
          fetchTransport,
        ),
    );
  }

  async rollback(
    siteId: string,
    deploymentId: string,
  ): Promise<SiteDetailResponse> {
    return this.#request(
      rollbackSiteRoute,
      siteDetailResponseSchema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      (options, fetchTransport) =>
        generatedRollbackSite(
          siteId,
          { deploymentId },
          options,
          fetchTransport,
        ),
    );
  }

  async updateRetention(
    siteId: string,
    retention: RetentionPolicy,
  ): Promise<SiteDetailResponse> {
    return this.#request(
      updateSiteRetentionRoute,
      siteDetailResponseSchema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      (options, fetchTransport) =>
        generatedUpdateSiteRetention(
          siteId,
          retention,
          options,
          fetchTransport,
        ),
    );
  }

  async restore(siteId: string): Promise<SiteDetailResponse> {
    return this.#request(
      restoreSiteRoute,
      siteDetailResponseSchema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      (options, fetchTransport) =>
        generatedRestoreSite(siteId, options, fetchTransport),
    );
  }

  async deleteSite(siteId: string): Promise<void> {
    await this.#request(
      deleteSiteRoute,
      deleteSiteRoute.success.schema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      (options, fetchTransport) =>
        generatedDeleteSite(siteId, options, fetchTransport),
    );
  }

  async #request<T>(
    contract: ManagementRouteContract,
    schema: ResponseSchema<T>,
    timeoutMs: number,
    operation: (
      options: RequestInit,
      fetchTransport: typeof globalThis.fetch,
    ) => Promise<GeneratedResponse>,
  ): Promise<T> {
    return runWithTimeout(
      this.#signal,
      timeoutMs,
      async (signal) => {
        const credential = await this.#credentialProvider.getCredential(signal);
        const headers =
          credential === null
            ? undefined
            : { Authorization: `${credential.scheme} ${credential.token}` };
        let responseStatus = 0;
        const fetchTransport: typeof globalThis.fetch = async (input, init) => {
          try {
            const response = await this.#fetch(this.#url(input), init);
            responseStatus = response.status;
            return response;
          } catch (error: unknown) {
            if (signal.aborted) {
              throw signal.reason;
            }
            throw networkError(this.#apiUrl, error);
          }
        };

        let response: GeneratedResponse;
        try {
          response = await operation(
            {
              signal,
              ...(headers === undefined ? {} : { headers }),
            },
            fetchTransport,
          );
        } catch (error: unknown) {
          if (error instanceof CliError || signal.aborted) {
            throw error;
          }
          if (error instanceof SyntaxError) {
            throw malformedResponse(responseStatus, error);
          }
          throw error;
        }

        if (response.status === contract.success.status) {
          return parseResponse(response.status, response.data, schema);
        }
        if (isDocumentedErrorStatus(contract, response.status)) {
          throw parseServerError(contract, response.status, response.data);
        }
        throw malformedResponse(
          response.status,
          new Error(`Unexpected HTTP ${response.status}`),
        );
      },
      { waitForOperationAfterAbort: true },
    );
  }

  #url(input: RequestInfo | URL): RequestInfo | URL {
    return typeof input === "string" && input.startsWith("/")
      ? `${this.#apiUrl}${input}`
      : input;
  }
}

function isDocumentedErrorStatus(
  contract: ManagementRouteContract,
  status: number,
): boolean {
  const documentedStatuses: readonly number[] = Object.values(
    contract.errorStatuses,
  );
  return documentedStatuses.includes(status);
}

function parseResponse<T>(
  status: number,
  data: unknown,
  schema: ResponseSchema<T>,
): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw malformedResponse(status, result.error);
  }
  return result.data;
}

function parseServerError(
  contract: ManagementRouteContract,
  status: number,
  data: unknown,
): CliError {
  const parsed = responseSchemaForStatus(contract, status).safeParse(data);
  if (!parsed.success) {
    return malformedResponse(status, parsed.error);
  }
  const response = parsed.data as ErrorResponse;
  if (errorStatusForRoute(contract, response.error.code) !== status) {
    return malformedResponse(
      status,
      new Error("Error code does not match the operation's HTTP status"),
    );
  }
  return serverError(status, response);
}

function serverError(status: number, response: ErrorResponse): CliError {
  const exitCode =
    status === 404 ? 3 : response.error.code === "STALE_DEPLOYMENT" ? 4 : 7;
  return new CliError(
    exitCode,
    response.error.code,
    response.error.message,
    response.error.details,
  );
}

function malformedResponse(status: number, cause: unknown): CliError {
  return new CliError(
    7,
    "MALFORMED_RESPONSE",
    "The Management API returned a response that does not match its contract.",
    { status },
    { cause },
  );
}

function networkError(apiUrl: string, cause: unknown): CliError {
  return new CliError(
    6,
    "NETWORK_ERROR",
    "The Management API could not be reached.",
    { apiUrl },
    { cause },
  );
}

function assertCanonicalUrlTarget(
  site: SiteDetailResponse,
  target: Extract<SiteTarget, { kind: "artifact-url" }>,
): void {
  if (site.slug !== target.slug) {
    throw malformedResponse(
      getSiteBySlugRoute.success.status,
      new Error("Site response does not identify the requested slug"),
    );
  }
  let url: URL;
  try {
    url = new URL(site.artifactUrl);
  } catch (error) {
    throw malformedResponse(200, error);
  }
  const expectedPath = `/s/${encodeURIComponent(target.slug)}/`;
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.pathname !== expectedPath
  ) {
    throw malformedResponse(
      200,
      new Error("Artifact URL does not identify the requested slug"),
    );
  }
  if (url.origin !== target.origin || url.pathname !== target.pathname) {
    throw new CliError(
      2,
      "INVALID_SITE_TARGET",
      "The Artifact URL belongs to a different Artifact origin. Use a Site UUID or a current URL returned by page list or page show.",
      {
        targetOrigin: target.origin,
        artifactOrigin: url.origin,
      },
    );
  }
}
