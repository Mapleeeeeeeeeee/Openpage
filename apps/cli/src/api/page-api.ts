import {
  createDeployment as generatedCreateDeployment,
  createSite as generatedCreateSite,
  deleteSite as generatedDeleteSite,
  getSite as generatedGetSite,
  getSiteBySlug as generatedGetSiteBySlug,
  listSites as generatedListSites,
  listAuditEvents as generatedListAuditEvents,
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
  listAuditEventsRoute,
  restoreSiteRoute,
  responseSchemaForStatus,
  rollbackSiteRoute,
  siteDetailResponseSchema,
  siteListResponseSchema,
  auditPageSchema,
  updateSiteRetentionRoute,
  type ErrorResponse,
  type ManagementRouteContract,
  type RetentionPolicy,
  type SiteDetailResponse,
  type SiteListResponse,
  type AuditListFilter,
  type AuditPage,
} from "@static-html-publishing/contracts";

import { CLI_ERROR_CODES, CliError, serverCliError } from "../cli-error.js";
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

export type PageApiResult<T> = { data: T; requestId: string };

export interface PageApi {
  listSites(): Promise<PageApiResult<SiteListResponse>>;
  listAuditEvents(filter: AuditListFilter): Promise<PageApiResult<AuditPage>>;
  createSite(
    input: CreateSiteInput,
  ): Promise<PageApiResult<SiteDetailResponse>>;
  resolveSite(target: SiteTarget): Promise<PageApiResult<SiteDetailResponse>>;
  createDeployment(
    siteId: string,
    input: CreateDeploymentInput,
  ): Promise<PageApiResult<SiteDetailResponse>>;
  rollback(
    siteId: string,
    deploymentId: string,
  ): Promise<PageApiResult<SiteDetailResponse>>;
  updateRetention(
    siteId: string,
    retention: RetentionPolicy,
  ): Promise<PageApiResult<SiteDetailResponse>>;
  restore(siteId: string): Promise<PageApiResult<SiteDetailResponse>>;
  deleteSite(siteId: string): Promise<PageApiResult<void>>;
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
type RequestAbortPolicy = "return-on-abort" | "wait-for-operation";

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

  async listSites(): Promise<PageApiResult<SiteListResponse>> {
    return this.#request(
      listSitesRoute,
      siteListResponseSchema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      "return-on-abort",
      (options, fetchTransport) => generatedListSites(options, fetchTransport),
    );
  }

  async listAuditEvents(
    filter: AuditListFilter,
  ): Promise<PageApiResult<AuditPage>> {
    return this.#request(
      listAuditEventsRoute,
      auditPageSchema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      "return-on-abort",
      (options, fetchTransport) =>
        generatedListAuditEvents(
          {
            ...(filter.cursor === null
              ? {
                  ...(filter.since === null ? {} : { since: filter.since }),
                  ...(filter.action === null ? {} : { action: filter.action }),
                  ...(filter.resourceId === null
                    ? {}
                    : { resource: filter.resourceId }),
                  ...(filter.outcome === null
                    ? {}
                    : { outcome: filter.outcome }),
                }
              : { cursor: filter.cursor }),
            limit: filter.limit,
          },
          options,
          fetchTransport,
        ),
    );
  }

  async createSite(
    input: CreateSiteInput,
  ): Promise<PageApiResult<SiteDetailResponse>> {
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
      "wait-for-operation",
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

  async resolveSite(
    target: SiteTarget,
  ): Promise<PageApiResult<SiteDetailResponse>> {
    if (target.kind === "site-id") {
      const result = await this.#request(
        getSiteRoute,
        siteDetailResponseSchema,
        MANAGEMENT_REQUEST_TIMEOUT_MS,
        "return-on-abort",
        (options, fetchTransport) =>
          generatedGetSite(target.siteId, options, fetchTransport),
      );
      if (result.data.id !== target.siteId) {
        throw malformedResponse(
          getSiteRoute.success.status,
          new Error("Site response does not identify the requested Site ID"),
          result.requestId,
        );
      }
      return result;
    }

    const result = await this.#request(
      getSiteBySlugRoute,
      siteDetailResponseSchema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      "return-on-abort",
      (options, fetchTransport) =>
        generatedGetSiteBySlug(target.slug, options, fetchTransport),
    );
    assertCanonicalUrlTarget(result.data, target, result.requestId);
    return result;
  }

  async createDeployment(
    siteId: string,
    input: CreateDeploymentInput,
  ): Promise<PageApiResult<SiteDetailResponse>> {
    return this.#request(
      createDeploymentRoute,
      siteDetailResponseSchema,
      ARTIFACT_UPLOAD_TIMEOUT_MS,
      "wait-for-operation",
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
  ): Promise<PageApiResult<SiteDetailResponse>> {
    return this.#request(
      rollbackSiteRoute,
      siteDetailResponseSchema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      "return-on-abort",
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
  ): Promise<PageApiResult<SiteDetailResponse>> {
    return this.#request(
      updateSiteRetentionRoute,
      siteDetailResponseSchema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      "return-on-abort",
      (options, fetchTransport) =>
        generatedUpdateSiteRetention(
          siteId,
          retention,
          options,
          fetchTransport,
        ),
    );
  }

  async restore(siteId: string): Promise<PageApiResult<SiteDetailResponse>> {
    return this.#request(
      restoreSiteRoute,
      siteDetailResponseSchema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      "return-on-abort",
      (options, fetchTransport) =>
        generatedRestoreSite(siteId, options, fetchTransport),
    );
  }

  async deleteSite(siteId: string): Promise<PageApiResult<void>> {
    return await this.#request(
      deleteSiteRoute,
      deleteSiteRoute.success.schema,
      MANAGEMENT_REQUEST_TIMEOUT_MS,
      "return-on-abort",
      (options, fetchTransport) =>
        generatedDeleteSite(siteId, options, fetchTransport),
    );
  }

  async #request<T>(
    contract: ManagementRouteContract,
    schema: ResponseSchema<T>,
    timeoutMs: number,
    abortPolicy: RequestAbortPolicy,
    operation: (
      options: RequestInit,
      fetchTransport: typeof globalThis.fetch,
    ) => Promise<GeneratedResponse>,
  ): Promise<PageApiResult<T>> {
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
        let requestId: string | null = null;
        const fetchTransport: typeof globalThis.fetch = async (input, init) => {
          try {
            const response = await this.#fetch(this.#url(input), init);
            responseStatus = response.status;
            requestId = parseRequestId(response.headers, response.status);
            return response;
          } catch (error: unknown) {
            if (error instanceof CliError) {
              throw error;
            }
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
            throw malformedResponse(responseStatus, error, requestId);
          }
          throw error;
        }

        if (response.status === contract.success.status) {
          return {
            data: parseResponse(
              response.status,
              response.data,
              schema,
              requireCapturedRequestId(requestId, response.status),
            ),
            requestId: requireCapturedRequestId(requestId, response.status),
          };
        }
        if (isDocumentedErrorStatus(contract, response.status)) {
          throw parseServerError(
            contract,
            response.status,
            response.data,
            requireCapturedRequestId(requestId, response.status),
          );
        }
        throw malformedResponse(
          response.status,
          new Error(`Unexpected HTTP ${response.status}`),
          requireCapturedRequestId(requestId, response.status),
        );
      },
      { waitForOperationAfterAbort: abortPolicy === "wait-for-operation" },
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
  requestId: string,
): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw malformedResponse(status, result.error, requestId);
  }
  return result.data;
}

function parseServerError(
  contract: ManagementRouteContract,
  status: number,
  data: unknown,
  requestId: string,
): CliError {
  const parsed = responseSchemaForStatus(contract, status).safeParse(data);
  if (!parsed.success) {
    return malformedResponse(status, parsed.error, requestId);
  }
  const response = parsed.data as ErrorResponse;
  if (errorStatusForRoute(contract, response.error.code) !== status) {
    return malformedResponse(
      status,
      new Error("Error code does not match the operation's HTTP status"),
      requestId,
    );
  }
  return serverError(response, requestId);
}

function serverError(response: ErrorResponse, requestId: string): CliError {
  return serverCliError(
    response.error.code,
    response.error.message,
    response.error.details,
    requestId,
  );
}

function parseRequestId(headers: Headers, status: number): string {
  const raw = headers.get("x-request-id");
  const value = raw?.trim() ?? "";
  if (
    value.length === 0 ||
    value.length > 128 ||
    !/^[\x21-\x7e]+$/u.test(value)
  ) {
    throw malformedResponse(
      status,
      new Error("Missing or invalid X-Request-Id header"),
    );
  }
  return value;
}

function requireCapturedRequestId(
  requestId: string | null,
  status: number,
): string {
  if (requestId === null) {
    throw malformedResponse(status, new Error("Missing X-Request-Id header"));
  }
  return requestId;
}

function malformedResponse(
  status: number,
  cause: unknown,
  requestId: string | null = null,
): CliError {
  return new CliError(
    CLI_ERROR_CODES.MALFORMED_RESPONSE,
    "The Management API returned a response that does not match its contract.",
    { status },
    { cause, requestId },
  );
}

function networkError(apiUrl: string, cause: unknown): CliError {
  return new CliError(
    "NETWORK_ERROR",
    "The Management API could not be reached.",
    { apiUrl },
    { cause },
  );
}

function assertCanonicalUrlTarget(
  site: SiteDetailResponse,
  target: Extract<SiteTarget, { kind: "artifact-url" }>,
  requestId: string,
): void {
  if (site.slug !== target.slug) {
    throw malformedResponse(
      getSiteBySlugRoute.success.status,
      new Error("Site response does not identify the requested slug"),
      requestId,
    );
  }
  const artifactOrigin = new URL(site.artifactUrl).origin;
  if (artifactOrigin !== target.origin) {
    throw new CliError(
      CLI_ERROR_CODES.INVALID_SITE_TARGET,
      "The Artifact URL belongs to a different Artifact origin. Use a Site UUID or a current URL returned by page list or page show.",
      {
        targetOrigin: target.origin,
        artifactOrigin,
      },
    );
  }
}
