import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createDeploymentRoute,
  createSiteRoute,
  defineJsonRoute,
  errorStatusForRoute,
  managementRouteContracts,
  multipartBodySchema,
  multipartFieldNames,
  responseSchemaForStatus,
  rollbackSiteRoute,
  routeSchema,
} from "../src/route-contracts.js";

describe("management route contracts", () => {
  it("gives every method and path one stable operation ID", () => {
    const operations = managementRouteContracts.map(
      ({ method, operationId, url }) => ({
        method,
        operationId,
        url,
      }),
    );

    expect(operations).toEqual([
      { method: "GET", url: "/health", operationId: "getHealth" },
      { method: "GET", url: "/api/sites", operationId: "listSites" },
      {
        method: "GET",
        url: "/api/audit/events",
        operationId: "listAuditEvents",
      },
      { method: "POST", url: "/api/sites", operationId: "createSite" },
      {
        method: "GET",
        url: "/api/sites/by-slug/:slug",
        operationId: "getSiteBySlug",
      },
      { method: "GET", url: "/api/sites/:siteId", operationId: "getSite" },
      {
        method: "POST",
        url: "/api/sites/:siteId/deployments",
        operationId: "createDeployment",
      },
      {
        method: "POST",
        url: "/api/sites/:siteId/rollback",
        operationId: "rollbackSite",
      },
      {
        method: "PATCH",
        url: "/api/sites/:siteId/retention",
        operationId: "updateSiteRetention",
      },
      {
        method: "POST",
        url: "/api/sites/:siteId/restore",
        operationId: "restoreSite",
      },
      {
        method: "DELETE",
        url: "/api/sites/:siteId",
        operationId: "deleteSite",
      },
    ]);
    expect(new Set(operations.map(({ operationId }) => operationId)).size).toBe(
      operations.length,
    );
  });

  it("documents every status that the current upload routes can return", () => {
    expect(Object.keys(createSiteRoute.responses).map(Number).sort()).toEqual([
      201, 400, 409, 413, 422, 500,
    ]);
    expect(
      Object.keys(createDeploymentRoute.responses).map(Number).sort(),
    ).toEqual([201, 400, 404, 409, 413, 422, 500]);
  });

  it("documents only rollback responses that can occur without an upload", () => {
    expect(Object.keys(rollbackSiteRoute.responses).map(Number).sort()).toEqual(
      [200, 400, 404, 409, 500],
    );
    expect(errorStatusForRoute(rollbackSiteRoute, "LIMIT_EXCEEDED")).toBe(
      undefined,
    );
    expect(errorStatusForRoute(rollbackSiteRoute, "INVALID_ARTIFACT")).toBe(
      undefined,
    );
    expect(errorStatusForRoute(rollbackSiteRoute, "SLUG_CONFLICT")).toBe(
      undefined,
    );
  });

  it("derives multipart field names and the binary artifact from one contract", () => {
    expect(multipartFieldNames(createSiteRoute)).toEqual([
      "name",
      "slug",
      "label",
      "retentionDays",
      "forever",
    ]);
    expect(multipartFieldNames(createDeploymentRoute)).toEqual([
      "label",
      "expectedActiveDeploymentId",
      "force",
    ]);

    expect(
      multipartBodySchema(createSiteRoute).safeParse({
        name: "Report",
        slug: "report",
        artifact: new File(["<h1>Report</h1>"], "index.html"),
      }).success,
    ).toBe(true);
    expect(
      multipartBodySchema(createSiteRoute).safeParse({
        name: "Report",
        slug: "report",
      }).success,
    ).toBe(false);
  });

  it("builds route schema metadata without a second status map", () => {
    const schema = routeSchema(createDeploymentRoute);

    expect(schema.operationId).toBe("createDeployment");
    expect(schema.params).toBe(createDeploymentRoute.params);
    expect(schema.response).toBe(createDeploymentRoute.responses);
    expect(
      schema.body?.safeParse({
        expectedActiveDeploymentId: "9ce79c34-3dd2-41e2-9dea-5a1742bf3e99",
        artifact: new File(["PK"], "site.zip"),
      }).success,
    ).toBe(true);
  });

  it("derives runtime success and error responses from the operation contract", () => {
    const successSchema = z.object({ accepted: z.literal(true) });
    const contract = defineJsonRoute({
      method: "POST",
      url: "/contract-test",
      operationId: "contractTest",
      body: z.object({ value: z.string() }),
      success: { status: 202, schema: successSchema },
      errorStatuses: { INVALID_INPUT: 400, INTERNAL_ERROR: 500 },
    });

    expect(Object.keys(contract.responses).map(Number).sort()).toEqual([
      202, 400, 500,
    ]);
    expect(responseSchemaForStatus(contract, contract.success.status)).toBe(
      successSchema,
    );
    expect(errorStatusForRoute(contract, "INVALID_INPUT")).toBe(400);
    expect(
      responseSchemaForStatus(contract, 400).safeParse({
        error: { code: "INVALID_INPUT", message: "Invalid", details: {} },
      }).success,
    ).toBe(true);
    expect(
      responseSchemaForStatus(contract, 400).safeParse({
        error: { code: "INTERNAL_ERROR", message: "Wrong status", details: {} },
      }).success,
    ).toBe(false);
    expect(
      responseSchemaForStatus(contract, 500).safeParse({
        error: { code: "INTERNAL_ERROR", message: "Failed", details: {} },
      }).success,
    ).toBe(true);
    expect(() => responseSchemaForStatus(contract, 201)).toThrowError(
      "Operation 'contractTest' does not declare HTTP 201",
    );
  });
});
