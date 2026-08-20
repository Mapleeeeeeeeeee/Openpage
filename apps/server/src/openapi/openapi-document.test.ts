import { describe, expect, it } from "vitest";

import {
  buildOpenApiDocument,
  serializeOpenApiDocument,
  type OpenApiDocument,
} from "./openapi-document.js";

describe("OpenAPI document", () => {
  it("describes the current management routes with operation-specific statuses", async () => {
    const document = await buildOpenApiDocument();

    expect(document.openapi).toBe("3.1.0");
    expect(countOperations(document)).toBe(11);
    expect(readOperation(document, "/api/sites", "get").operationId).toBe(
      "listSites",
    );
    expect(readOperation(document, "/api/sites", "post").operationId).toBe(
      "createSite",
    );
    expect(
      Object.keys(readResponses(document, "/api/sites", "post")).sort(),
    ).toEqual(["201", "400", "409", "413", "422", "500"]);
    expect(
      Object.keys(
        readResponses(document, "/api/sites/{siteId}/deployments", "post"),
      ).sort(),
    ).toEqual(["201", "400", "404", "409", "413", "422", "500"]);
    expect(readOperation(document, "/health", "get").operationId).toBe(
      "getHealth",
    );
    expect(
      readOperation(document, "/api/sites/by-slug/{slug}", "get").operationId,
    ).toBe("getSiteBySlug");

    const listErrors = readObject(
      readObject(readResponses(document, "/api/sites", "get")["500"]).content,
    );
    const errorEnvelope = readObject(
      readObject(listErrors["application/json"]).schema,
    );
    const errorObject = readObject(readObject(errorEnvelope.properties).error);
    expect(errorObject.required).toEqual(
      expect.arrayContaining(["code", "details", "message"]),
    );
    expect(errorObject.required).toHaveLength(3);

    expect(
      readErrorCodeEnum(document, "/api/sites/{siteId}", "get", "404"),
    ).toEqual(["SITE_NOT_FOUND"]);
    expect(
      readErrorCodeEnum(
        document,
        "/api/sites/{siteId}/deployments",
        "post",
        "409",
      ),
    ).toEqual(["SITE_EXPIRED", "STALE_DEPLOYMENT", "SYSTEM_SITE_IMMUTABLE"]);
    expect(readErrorCodeEnum(document, "/api/sites", "post", "409")).toEqual([
      "SLUG_CONFLICT",
    ]);
    const auditOperation = readOperation(document, "/api/audit/events", "get");
    expect(auditOperation.operationId).toBe("listAuditEvents");
    expect(
      Object.keys(readResponses(document, "/api/audit/events", "get")).sort(),
    ).toEqual(["200", "400", "500", "503"]);
    expect(
      readErrorCodeEnum(document, "/api/audit/events", "get", "503"),
    ).toEqual(["AUDIT_QUERY_TEMPORARILY_UNAVAILABLE"]);
    expect(
      (auditOperation.parameters as Array<{ name: string }>).map(
        ({ name }) => name,
      ),
    ).toEqual(["since", "action", "resource", "outcome", "limit", "cursor"]);
  });

  it("documents streaming uploads as required binary multipart without changing the handler", async () => {
    const document = await buildOpenApiDocument();
    const requestBody = readObject(
      readOperation(document, "/api/sites", "post").requestBody,
    );
    const content = readObject(requestBody.content);
    const multipart = readObject(content["multipart/form-data"]);
    const schema = readObject(multipart.schema);
    const properties = readObject(schema.properties);

    expect(schema.required).toEqual(["artifact"]);
    expect(properties.artifact).toEqual({ format: "binary", type: "string" });
    expect(readObject(properties.name).type).toBe("string");
    expect(readObject(properties.slug).type).toBe("string");
    expect(readObject(properties.label).type).toBe("string");
    expect(readObject(properties.retentionDays).type).toBe("string");
    expect(readObject(properties.forever).enum).toEqual(["true"]);

    const deploymentBody = readObject(
      readOperation(document, "/api/sites/{siteId}/deployments", "post")
        .requestBody,
    );
    const deploymentContent = readObject(deploymentBody.content);
    const deploymentMultipart = readObject(
      deploymentContent["multipart/form-data"],
    );
    const deploymentSchema = readObject(deploymentMultipart.schema);
    expect(deploymentSchema.required).toEqual([
      "expectedActiveDeploymentId",
      "artifact",
    ]);
  });

  it("serializes the same discovered routes to byte-identical JSON", async () => {
    const first = serializeOpenApiDocument(await buildOpenApiDocument());
    const second = serializeOpenApiDocument(await buildOpenApiDocument());

    expect(first).toBe(second);
    expect(first.endsWith("\n")).toBe(true);
    expect(first.endsWith("\n\n")).toBe(false);
  });
});

function readOperation(
  document: OpenApiDocument,
  routePath: string,
  method: string,
): Record<string, unknown> {
  const paths = readObject(document.paths);
  const pathItem = readObject(paths[routePath]);
  return readObject(pathItem[method]);
}

function readErrorCodeEnum(
  document: OpenApiDocument,
  routePath: string,
  method: string,
  status: string,
): unknown {
  const response = readObject(
    readResponses(document, routePath, method)[status],
  );
  const content = readObject(response.content);
  const schema = readObject(readObject(content["application/json"]).schema);
  const error = readObject(readObject(schema.properties).error);
  const code = readObject(readObject(error.properties).code);
  return code.enum;
}

function readResponses(
  document: OpenApiDocument,
  routePath: string,
  method: string,
): Record<string, unknown> {
  return readObject(readOperation(document, routePath, method).responses);
}

function readObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Expected an object in the generated OpenAPI document");
  }
  return value as Record<string, unknown>;
}

function countOperations(document: OpenApiDocument): number {
  const httpMethods = new Set([
    "delete",
    "get",
    "head",
    "options",
    "patch",
    "post",
    "put",
    "trace",
  ]);
  return Object.values(readObject(document.paths)).reduce(
    (count, pathItem) =>
      count +
      Object.keys(readObject(pathItem)).filter((key) => httpMethods.has(key))
        .length,
    0,
  );
}
