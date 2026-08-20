import { z } from "zod";

import {
  errorResponseSchemaForCodes,
  type ErrorCode,
} from "./error-contracts.js";
import { auditListQuerySchema, auditPageSchema } from "./audit-contracts.js";
import {
  createSiteFieldsSchema,
  createDeploymentFieldsSchema,
  healthResponseSchema,
  rollbackRequestSchema,
  siteDetailResponseSchema,
  siteIdParamsSchema,
  siteListResponseSchema,
  slugParamsSchema,
  updateRetentionRequestSchema,
} from "./site-contracts.js";

type ManagementMethod = "DELETE" | "GET" | "PATCH" | "POST";
type ErrorHttpStatus = 400 | 404 | 409 | 413 | 422 | 500 | 503;
type RouteResponses = Readonly<Record<number, z.ZodType>>;
type RouteErrorStatuses = Readonly<Partial<Record<ErrorCode, ErrorHttpStatus>>>;

type RouteSuccess = {
  status: number;
  schema: z.ZodType;
};

type BaseRouteContract = {
  method: ManagementMethod;
  url: string;
  operationId: string;
  params?: z.ZodType;
  querystring?: z.ZodType;
  success: RouteSuccess;
  errorStatuses: RouteErrorStatuses;
  responses: RouteResponses;
};

export type JsonRouteContract = BaseRouteContract & {
  kind: "json";
  body?: z.ZodType;
};

export type StreamingMultipartRouteContract = BaseRouteContract & {
  kind: "streaming-multipart";
  multipart: {
    artifactField: string;
    fields: z.ZodObject<z.ZodRawShape>;
  };
};

export type ManagementRouteContract =
  JsonRouteContract | StreamingMultipartRouteContract;

type JsonRouteDefinition = Omit<JsonRouteContract, "kind" | "responses">;
type StreamingMultipartRouteDefinition = Omit<
  StreamingMultipartRouteContract,
  "kind" | "responses"
>;

export function defineJsonRoute<const Definition extends JsonRouteDefinition>(
  definition: Definition,
): Definition & { kind: "json"; responses: RouteResponses } {
  return Object.freeze({
    ...definition,
    kind: "json" as const,
    responses: buildResponses(definition.success, definition.errorStatuses),
  });
}

export function defineStreamingMultipartRoute<
  const Definition extends StreamingMultipartRouteDefinition,
>(
  definition: Definition,
): Definition & { kind: "streaming-multipart"; responses: RouteResponses } {
  return Object.freeze({
    ...definition,
    kind: "streaming-multipart" as const,
    responses: buildResponses(definition.success, definition.errorStatuses),
  });
}

export function multipartBodySchema(
  contract: StreamingMultipartRouteContract,
): z.ZodObject<z.ZodRawShape> {
  return contract.multipart.fields.extend({
    [contract.multipart.artifactField]: z.file(),
  });
}

export function multipartFieldNames(
  contract: StreamingMultipartRouteContract,
): readonly string[] {
  return Object.freeze(Object.keys(contract.multipart.fields.shape));
}

export function routeSchema(contract: ManagementRouteContract): {
  operationId: string;
  consumes?: readonly ["multipart/form-data"];
  params?: z.ZodType;
  querystring?: z.ZodType;
  body?: z.ZodType;
  response: RouteResponses;
} {
  const params =
    contract.params === undefined ? {} : { params: contract.params };
  const body =
    contract.kind === "streaming-multipart"
      ? { body: multipartBodySchema(contract) }
      : contract.body === undefined
        ? {}
        : { body: contract.body };
  return {
    operationId: contract.operationId,
    ...(contract.kind === "streaming-multipart"
      ? { consumes: ["multipart/form-data"] as const }
      : {}),
    ...params,
    ...(contract.querystring === undefined
      ? {}
      : { querystring: contract.querystring }),
    ...body,
    response: contract.responses,
  };
}

export function errorStatusForRoute(
  contract: ManagementRouteContract,
  code: ErrorCode,
): ErrorHttpStatus | undefined {
  return contract.errorStatuses[code];
}

export function responseSchemaForStatus(
  contract: ManagementRouteContract,
  status: number,
): z.ZodType {
  const schema = contract.responses[status];
  if (schema === undefined) {
    throw new TypeError(
      `Operation '${contract.operationId}' does not declare HTTP ${status}`,
    );
  }
  return schema;
}

function buildResponses(
  success: RouteSuccess,
  errorStatuses: RouteErrorStatuses,
): RouteResponses {
  const responses: Record<number, z.ZodType> = {
    [success.status]: success.schema,
  };
  const codesByStatus = new Map<ErrorHttpStatus, ErrorCode[]>();
  for (const [code, status] of Object.entries(errorStatuses) as [
    ErrorCode,
    ErrorHttpStatus,
  ][]) {
    const codes = codesByStatus.get(status) ?? [];
    codes.push(code);
    codesByStatus.set(status, codes);
  }
  for (const [status, codes] of codesByStatus) {
    const firstCode = codes[0];
    if (firstCode === undefined) {
      throw new TypeError(`HTTP ${status} has no declared error codes`);
    }
    responses[status] = errorResponseSchemaForCodes([
      firstCode,
      ...codes.slice(1),
    ]);
  }
  return Object.freeze(responses);
}

export const getHealthRoute = defineJsonRoute({
  method: "GET",
  url: "/health",
  operationId: "getHealth",
  success: { status: 200, schema: healthResponseSchema },
  errorStatuses: { INTERNAL_ERROR: 503 },
});

export const listSitesRoute = defineJsonRoute({
  method: "GET",
  url: "/api/sites",
  operationId: "listSites",
  success: { status: 200, schema: siteListResponseSchema },
  errorStatuses: { INTERNAL_ERROR: 500 },
});

export const listAuditEventsRoute = defineJsonRoute({
  method: "GET",
  url: "/api/audit/events",
  operationId: "listAuditEvents",
  querystring: auditListQuerySchema,
  success: { status: 200, schema: auditPageSchema },
  errorStatuses: {
    INVALID_INPUT: 400,
    AUDIT_QUERY_TEMPORARILY_UNAVAILABLE: 503,
    INTERNAL_ERROR: 500,
  },
});

export const createSiteRoute = defineStreamingMultipartRoute({
  method: "POST",
  url: "/api/sites",
  operationId: "createSite",
  multipart: {
    artifactField: "artifact",
    fields: createSiteFieldsSchema,
  },
  success: { status: 201, schema: siteDetailResponseSchema },
  errorStatuses: {
    INVALID_INPUT: 400,
    SLUG_CONFLICT: 409,
    LIMIT_EXCEEDED: 413,
    INVALID_ARTIFACT: 422,
    INTERNAL_ERROR: 500,
  },
});

export const getSiteRoute = defineJsonRoute({
  method: "GET",
  url: "/api/sites/:siteId",
  operationId: "getSite",
  params: siteIdParamsSchema,
  success: { status: 200, schema: siteDetailResponseSchema },
  errorStatuses: {
    INVALID_INPUT: 400,
    SITE_NOT_FOUND: 404,
    INTERNAL_ERROR: 500,
  },
});

export const getSiteBySlugRoute = defineJsonRoute({
  method: "GET",
  url: "/api/sites/by-slug/:slug",
  operationId: "getSiteBySlug",
  params: slugParamsSchema,
  success: { status: 200, schema: siteDetailResponseSchema },
  errorStatuses: {
    INVALID_INPUT: 400,
    SITE_NOT_FOUND: 404,
    INTERNAL_ERROR: 500,
  },
});

export const createDeploymentRoute = defineStreamingMultipartRoute({
  method: "POST",
  url: "/api/sites/:siteId/deployments",
  operationId: "createDeployment",
  params: siteIdParamsSchema,
  multipart: {
    artifactField: "artifact",
    fields: createDeploymentFieldsSchema,
  },
  success: { status: 201, schema: siteDetailResponseSchema },
  errorStatuses: {
    INVALID_INPUT: 400,
    SITE_NOT_FOUND: 404,
    SITE_EXPIRED: 409,
    STALE_DEPLOYMENT: 409,
    SYSTEM_SITE_IMMUTABLE: 409,
    LIMIT_EXCEEDED: 413,
    INVALID_ARTIFACT: 422,
    INTERNAL_ERROR: 500,
  },
});

export const rollbackSiteRoute = defineJsonRoute({
  method: "POST",
  url: "/api/sites/:siteId/rollback",
  operationId: "rollbackSite",
  params: siteIdParamsSchema,
  body: rollbackRequestSchema,
  success: { status: 200, schema: siteDetailResponseSchema },
  errorStatuses: {
    INVALID_INPUT: 400,
    SITE_NOT_FOUND: 404,
    DEPLOYMENT_NOT_FOUND: 404,
    SITE_EXPIRED: 409,
    SYSTEM_SITE_IMMUTABLE: 409,
    INTERNAL_ERROR: 500,
  },
});

export const updateSiteRetentionRoute = defineJsonRoute({
  method: "PATCH",
  url: "/api/sites/:siteId/retention",
  operationId: "updateSiteRetention",
  params: siteIdParamsSchema,
  body: updateRetentionRequestSchema,
  success: { status: 200, schema: siteDetailResponseSchema },
  errorStatuses: {
    INVALID_INPUT: 400,
    SITE_NOT_FOUND: 404,
    SITE_EXPIRED: 409,
    SYSTEM_SITE_IMMUTABLE: 409,
    INTERNAL_ERROR: 500,
  },
});

export const restoreSiteRoute = defineJsonRoute({
  method: "POST",
  url: "/api/sites/:siteId/restore",
  operationId: "restoreSite",
  params: siteIdParamsSchema,
  success: { status: 200, schema: siteDetailResponseSchema },
  errorStatuses: {
    INVALID_INPUT: 400,
    SITE_NOT_FOUND: 404,
    SITE_NOT_EXPIRED: 409,
    SYSTEM_SITE_IMMUTABLE: 409,
    INTERNAL_ERROR: 500,
  },
});

export const deleteSiteRoute = defineJsonRoute({
  method: "DELETE",
  url: "/api/sites/:siteId",
  operationId: "deleteSite",
  params: siteIdParamsSchema,
  success: { status: 204, schema: z.undefined() },
  errorStatuses: {
    INVALID_INPUT: 400,
    SITE_NOT_FOUND: 404,
    SYSTEM_SITE_IMMUTABLE: 409,
    INTERNAL_ERROR: 500,
  },
});

export const managementRouteContracts = Object.freeze([
  getHealthRoute,
  listSitesRoute,
  listAuditEventsRoute,
  createSiteRoute,
  getSiteBySlugRoute,
  getSiteRoute,
  createDeploymentRoute,
  rollbackSiteRoute,
  updateSiteRetentionRoute,
  restoreSiteRoute,
  deleteSiteRoute,
]);

const managementRoutesByOperationId: ReadonlyMap<
  string,
  ManagementRouteContract
> = new Map(
  managementRouteContracts.map((contract) => [contract.operationId, contract]),
);

export function managementRouteForOperationId(
  operationId: string,
): ManagementRouteContract | undefined {
  return managementRoutesByOperationId.get(operationId);
}
