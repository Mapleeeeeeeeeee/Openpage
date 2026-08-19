import {
  errorResponseSchema,
  siteDetailResponseSchema,
  siteListResponseSchema,
  type ErrorCode,
  type ErrorResponse,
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

export type SiteApi = {
  listSites(): Promise<SiteListResponse>;
  createSite(input: CreateSiteRequest): Promise<SiteDetailResponse>;
  getSite(siteId: string): Promise<SiteDetailResponse>;
  publishDeployment(
    siteId: string,
    artifact: File,
    expectedActiveDeploymentId: string,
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

export class SiteApiClient implements SiteApi {
  readonly #baseUrl: string;
  readonly #fetch: FetchTransport;

  public constructor(
    baseUrl = "",
    fetchTransport: FetchTransport = globalThis.fetch,
  ) {
    this.#baseUrl = baseUrl.replace(/\/$/u, "");
    this.#fetch = fetchTransport.bind(globalThis);
  }

  public async listSites(): Promise<SiteListResponse> {
    return this.#request("/api/sites", 200, siteListResponseSchema);
  }

  public async createSite(
    input: CreateSiteRequest,
  ): Promise<SiteDetailResponse> {
    const body = new FormData();
    body.set("name", input.name);
    body.set("slug", input.slug);
    body.set("artifact", input.artifact);

    return this.#request("/api/sites", 201, siteDetailResponseSchema, {
      method: "POST",
      body,
    });
  }

  public async getSite(siteId: string): Promise<SiteDetailResponse> {
    return this.#request(
      `/api/sites/${encodeURIComponent(siteId)}`,
      200,
      siteDetailResponseSchema,
    );
  }

  public async publishDeployment(
    siteId: string,
    artifact: File,
    expectedActiveDeploymentId: string,
  ): Promise<SiteDetailResponse> {
    const body = new FormData();
    body.set("artifact", artifact);
    body.set("expectedActiveDeploymentId", expectedActiveDeploymentId);

    return this.#request(
      `/api/sites/${encodeURIComponent(siteId)}/deployments`,
      201,
      siteDetailResponseSchema,
      { method: "POST", body },
    );
  }

  public async rollback(
    siteId: string,
    deploymentId: string,
  ): Promise<SiteDetailResponse> {
    return this.#request(
      `/api/sites/${encodeURIComponent(siteId)}/rollback`,
      200,
      siteDetailResponseSchema,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deploymentId }),
      },
    );
  }

  public async updateRetention(
    siteId: string,
    policy: RetentionPolicy,
  ): Promise<SiteDetailResponse> {
    return this.#request(
      `/api/sites/${encodeURIComponent(siteId)}/retention`,
      200,
      siteDetailResponseSchema,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(policy),
      },
    );
  }

  public async restore(siteId: string): Promise<SiteDetailResponse> {
    return this.#request(
      `/api/sites/${encodeURIComponent(siteId)}/restore`,
      200,
      siteDetailResponseSchema,
      { method: "POST" },
    );
  }

  public async deleteSite(siteId: string): Promise<void> {
    const response = await this.#fetch(
      this.#url(`/api/sites/${encodeURIComponent(siteId)}`),
      { method: "DELETE" },
    );
    if (!response.ok) {
      throw await toApiError(response);
    }
    if (response.status !== 204) {
      throw malformedResponseError(
        response.status,
        new Error("Expected HTTP 204"),
      );
    }
  }

  async #request<T>(
    path: string,
    expectedStatus: number,
    schema: ResponseSchema<T>,
    init?: RequestInit,
  ): Promise<T> {
    const response = await this.#fetch(this.#url(path), init);
    if (!response.ok) {
      throw await toApiError(response);
    }
    if (response.status !== expectedStatus) {
      throw malformedResponseError(
        response.status,
        new Error(`Expected HTTP ${expectedStatus}`),
      );
    }

    const body = await parseJson(response);
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw malformedResponseError(response.status, parsed.error);
    }
    return parsed.data;
  }

  #url(path: string): string {
    return `${this.#baseUrl}${path}`;
  }
}

async function toApiError(response: Response): Promise<ApiError> {
  const body = await parseJson(response);
  const parsed = errorResponseSchema.safeParse(body);
  if (!parsed.success) {
    return malformedResponseError(response.status, parsed.error);
  }
  return documentedApiError(response.status, parsed.data);
}

async function parseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error: unknown) {
    throw malformedResponseError(response.status, error);
  }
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
