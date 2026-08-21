import swagger from "@fastify/swagger";
import fastify from "fastify";
import { createJsonSchemaTransform } from "fastify-type-provider-zod";

import { registerSiteController } from "../controllers/site-controller.js";

type JsonPrimitive = boolean | null | number | string;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type OpenApiDocument = { [key: string]: JsonValue };

const unavailableDuringSchemaDiscovery = (): never => {
  throw new Error(
    "Service methods are unavailable during OpenAPI schema discovery",
  );
};

export async function buildOpenApiDocument(): Promise<OpenApiDocument> {
  const app = fastify({ logger: false });
  try {
    await app.register(swagger, {
      openapi: {
        openapi: "3.1.0",
        info: {
          title: "Static HTML Publishing Management API",
          version: "0.1.0",
        },
      },
      transform: createJsonSchemaTransform({
        zodToJsonConfig: { target: "draft-2020-12" },
      }),
    });
    await registerSiteController(app, {
      publishingService: {
        createSite: unavailableDuringSchemaDiscovery,
        publishDeployment: unavailableDuringSchemaDiscovery,
        rollback: unavailableDuringSchemaDiscovery,
        deleteSite: unavailableDuringSchemaDiscovery,
      },
      queryService: {
        listSites: unavailableDuringSchemaDiscovery,
        getSite: unavailableDuringSchemaDiscovery,
        getSiteBySlug: unavailableDuringSchemaDiscovery,
      },
      retentionService: {
        updatePolicy: unavailableDuringSchemaDiscovery,
        restore: unavailableDuringSchemaDiscovery,
      },
      auditQueryService: { list: unavailableDuringSchemaDiscovery },
      requestObserver: {
        register() {},
        noteError() {},
        writeFailure() {},
        contextFor() {
          return null;
        },
        observeArtifactBody() {},
        observeBadUrl() {},
      },
      auditAttemptObserver: { recordOnce() {} },
      healthCheck: unavailableDuringSchemaDiscovery,
      maxUploadBytes: 1,
    });
    await app.ready();
    return sortJsonValue(assertJsonObject(app.swagger()));
  } finally {
    await app.close();
  }
}

export function serializeOpenApiDocument(document: OpenApiDocument): string {
  return `${JSON.stringify(sortJsonValue(document), null, 2)}\n`;
}

function assertJsonObject(value: unknown): OpenApiDocument {
  if (!isJsonObject(value)) {
    throw new TypeError("Swagger did not produce a JSON object");
  }
  return value;
}

function isJsonObject(value: unknown): value is OpenApiDocument {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortJsonValue<T extends JsonValue>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonValue(item)) as T;
  }
  if (isJsonObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => compareJsonKeys(left, right))
        .map(([key, item]) => [key, sortJsonValue(item)]),
    ) as T;
  }
  return value;
}

function compareJsonKeys(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}
