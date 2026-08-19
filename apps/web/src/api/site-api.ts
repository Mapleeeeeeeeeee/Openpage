import {
  createDeployment as generatedCreateDeployment,
  createSite as generatedCreateSite,
  deleteSite as generatedDeleteSite,
  getSite as generatedGetSite,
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
  getSiteRoute,
  listSitesRoute,
  restoreSiteRoute,
  responseSchemaForStatus,
  rollbackSiteRoute,
  siteDetailResponseSchema,
  siteListResponseSchema,
  updateSiteRetentionRoute,
  type ErrorCode,
  type ErrorResponse,
  type ManagementRouteContract,
  type RetentionPolicy,
  type SiteDetailResponse,
  type SiteListResponse,
} from "@static-html-publishing/contracts";

export const MALFORMED_RESPONSE_MESSAGE = "伺服器回應格式不正確";

type ErrorDetails = Record<string, string | number>;

export class ApiError extends Error {
  public constructor(
    message: string,
    readonly status: number,
    readonly code: ErrorCode | null,
    readonly details: ErrorDetails,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ApiError";
  }
}

export type CreateSiteRequest = {
  name: string;
  slug: string;
  artifact: File;
};

export type PublishDeploymentOptions = {
  label?: string;
  force?: boolean;
};

export type SiteApi = {
  listSites(): Promise<SiteListResponse>;
  createSite(input: CreateSiteRequest): Promise<SiteDetailResponse>;
  getSite(siteId: string): Promise<SiteDetailResponse>;
  publishDeployment(
    siteId: string,
    artifact: File,
    expectedActiveDeploymentId: string,
    options?: PublishDeploymentOptions,
  ): Promise<SiteDetailResponse>;
  rollback(siteId: string, deploymentId: string): Promise<SiteDetailResponse>;
  updateRetention(
    siteId: string,
    policy: RetentionPolicy,
  ): Promise<SiteDetailResponse>;
  restore(siteId: string): Promise<SiteDetailResponse>;
  deleteSite(siteId: string): Promise<void>;
};

export type FetchTransport = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

type ResponseSchema<T> = {
  safeParse(
    input: unknown,
  ): { success: true; data: T } | { success: false; error: unknown };
};

type GeneratedResponse = {
  status: number;
  data: unknown;
};

type GeneratedOperation = (
  fetchTransport: typeof globalThis.fetch,
) => Promise<GeneratedResponse>;

export class SiteApiClient implements SiteApi {
  readonly #baseUrl: string;
  readonly #fetch: FetchTransport;

  public constructor(
    baseUrl = "",
    fetchTransport: FetchTransport = globalThis.fetch,
  ) {
    this.#baseUrl = normalizeBaseUrl(baseUrl);
    this.#fetch = fetchTransport.bind(globalThis);
  }

  public async listSites(): Promise<SiteListResponse> {
    return this.#request(
      listSitesRoute,
      siteListResponseSchema,
      (fetchTransport) => generatedListSites(undefined, fetchTransport),
    );
  }

  public async createSite(
    input: CreateSiteRequest,
  ): Promise<SiteDetailResponse> {
    return this.#request(
      createSiteRoute,
      siteDetailResponseSchema,
      (fetchTransport) =>
        generatedCreateSite(
          {
            name: input.name,
            slug: input.slug,
            artifact: input.artifact,
          },
          undefined,
          fetchTransport,
        ),
    );
  }

  public async getSite(siteId: string): Promise<SiteDetailResponse> {
    return this.#request(
      getSiteRoute,
      siteDetailResponseSchema,
      (fetchTransport) => generatedGetSite(siteId, undefined, fetchTransport),
    );
  }

  public async publishDeployment(
    siteId: string,
    artifact: File,
    expectedActiveDeploymentId: string,
    options: PublishDeploymentOptions = {},
  ): Promise<SiteDetailResponse> {
    return this.#request(
      createDeploymentRoute,
      siteDetailResponseSchema,
      (fetchTransport) =>
        generatedCreateDeployment(
          siteId,
          {
            artifact,
            expectedActiveDeploymentId,
            ...(options.label === undefined ? {} : { label: options.label }),
            ...(options.force === true ? { force: "true" as const } : {}),
          },
          undefined,
          fetchTransport,
        ),
    );
  }

  public async rollback(
    siteId: string,
    deploymentId: string,
  ): Promise<SiteDetailResponse> {
    return this.#request(
      rollbackSiteRoute,
      siteDetailResponseSchema,
      (fetchTransport) =>
        generatedRollbackSite(
          siteId,
          { deploymentId },
          undefined,
          fetchTransport,
        ),
    );
  }

  public async updateRetention(
    siteId: string,
    policy: RetentionPolicy,
  ): Promise<SiteDetailResponse> {
    return this.#request(
      updateSiteRetentionRoute,
      siteDetailResponseSchema,
      (fetchTransport) =>
        generatedUpdateSiteRetention(siteId, policy, undefined, fetchTransport),
    );
  }

  public async restore(siteId: string): Promise<SiteDetailResponse> {
    return this.#request(
      restoreSiteRoute,
      siteDetailResponseSchema,
      (fetchTransport) =>
        generatedRestoreSite(siteId, undefined, fetchTransport),
    );
  }

  public async deleteSite(siteId: string): Promise<void> {
    await this.#request(
      deleteSiteRoute,
      deleteSiteRoute.success.schema,
      (fetchTransport) =>
        generatedDeleteSite(siteId, undefined, fetchTransport),
    );
  }

  async #request<T>(
    contract: ManagementRouteContract,
    schema: ResponseSchema<T>,
    request: GeneratedOperation,
  ): Promise<T> {
    let responseStatus = 0;
    const fetchTransport: typeof globalThis.fetch = async (input, init) => {
      const response = await this.#fetch(this.#url(input), init);
      responseStatus = response.status;
      return response;
    };

    let response: GeneratedResponse;
    try {
      response = await request(fetchTransport);
    } catch (error: unknown) {
      if (error instanceof SyntaxError) {
        throw malformedResponseError(responseStatus, error);
      }
      throw error;
    }

    if (response.status === contract.success.status) {
      return parseCanonicalResponse(response.status, response.data, schema);
    }
    if (isDocumentedErrorStatus(contract, response.status)) {
      throw parseDocumentedApiError(contract, response.status, response.data);
    }
    throw malformedResponseError(
      response.status,
      new Error(`Unexpected HTTP ${response.status}`),
    );
  }

  #url(input: RequestInfo | URL): RequestInfo | URL {
    if (
      this.#baseUrl === "" ||
      typeof input !== "string" ||
      !input.startsWith("/")
    ) {
      return input;
    }
    return `${this.#baseUrl}${input}`;
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/u, "");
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

function parseCanonicalResponse<T>(
  status: number,
  data: unknown,
  schema: ResponseSchema<T>,
): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw malformedResponseError(status, parsed.error);
  }
  return parsed.data;
}

function parseDocumentedApiError(
  contract: ManagementRouteContract,
  status: number,
  data: unknown,
): ApiError {
  const parsed = responseSchemaForStatus(contract, status).safeParse(data);
  if (!parsed.success) {
    return malformedResponseError(status, parsed.error);
  }
  const response = parsed.data as ErrorResponse;
  if (errorStatusForRoute(contract, response.error.code) !== status) {
    return malformedResponseError(
      status,
      new Error("Error code does not match the operation's HTTP status"),
    );
  }
  return documentedApiError(status, response);
}

function documentedApiError(status: number, response: ErrorResponse): ApiError {
  return new ApiError(
    response.error.message,
    status,
    response.error.code,
    response.error.details,
  );
}

function malformedResponseError(status: number, cause: unknown): ApiError {
  return new ApiError(MALFORMED_RESPONSE_MESSAGE, status, null, {}, { cause });
}

export const siteApi: SiteApi = new SiteApiClient();
