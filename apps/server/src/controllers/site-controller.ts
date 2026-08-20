import { createReadStream, type ReadStream } from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";

import multipart from "@fastify/multipart";
import {
  createDeploymentRoute,
  createSiteRoute,
  deleteSiteRoute,
  errorStatusForRoute,
  getHealthRoute,
  getSiteBySlugRoute,
  getSiteRoute,
  listSitesRoute,
  listAuditEventsRoute,
  managementRouteForOperationId,
  multipartFieldNames,
  responseSchemaForStatus,
  restoreSiteRoute,
  rollbackSiteRoute,
  routeSchema,
  siteIdSchema,
  updateSiteRetentionRoute,
  type AuditAttemptInput,
  type ErrorCode,
  type ManagementRouteContract,
} from "@static-html-publishing/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { FastifySchemaCompiler } from "fastify/types/schema.js";
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { z } from "zod";

import { DomainError } from "../domain/errors.js";
import type { RequestObserver } from "../observability/request-observer.js";
import {
  parseManagementHttpOperation,
  type ManagementHttpOperation,
} from "../observability/metrics.js";
import type { PublishingService } from "../services/publishing-service.js";
import type { SiteQueryService } from "../services/site-query-service.js";
import type { AuditQueryService } from "../services/audit-query-service.js";
import type { SiteRetentionService } from "../services/site-retention-service.js";
import {
  createAuditAttemptToken,
  type AuditAttemptObserver,
} from "../services/audit-attempt-observer.js";

const MAX_MULTIPART_FIELDS = 10;
const MAX_MULTIPART_FILES = 10;
const MAX_MULTIPART_PARTS = 20;
const MAX_FIELD_BYTES = 1024;
const MANAGEMENT_OPERATION_CONFIG_KEY = "managementOperationId";

declare module "fastify" {
  interface FastifyContextConfig {
    managementOperationId?: string;
  }
}

type ErrorWithCode = Error & { code?: string };

export type SiteControllerOptions = {
  publishingService: Pick<
    PublishingService,
    "createSite" | "publishDeployment" | "rollback" | "deleteSite"
  >;
  queryService: Pick<
    SiteQueryService,
    "listSites" | "getSite" | "getSiteBySlug"
  >;
  retentionService: Pick<SiteRetentionService, "updatePolicy" | "restore">;
  auditQueryService?: Pick<AuditQueryService, "list">;
  healthCheck: () => void | Promise<void>;
  maxUploadBytes: number;
  multipartStagingDirectory?: string;
  requestObserver?: RequestObserver;
  auditAttemptObserver?: Pick<AuditAttemptObserver, "recordOnce">;
};

type ControllerAuditState = {
  token: object;
  serviceStarted: boolean;
  intent: Omit<AuditAttemptInput, "outcome" | "errorCode" | "resourceType">;
};

type StagedUpload = {
  filename: string;
  path: string;
  directory: string;
};

class RequestInputError extends Error {
  public constructor(
    readonly code: "INVALID_INPUT" | "INVALID_ARTIFACT" | "LIMIT_EXCEEDED",
    message: string,
    readonly details: Record<string, string | number> = {},
  ) {
    super(message);
    this.name = "RequestInputError";
  }
}

export async function registerSiteController(
  fastify: FastifyInstance,
  options: SiteControllerOptions,
): Promise<void> {
  await fastify.register(async (managementApi) => {
    managementApi.addHook("onRequest", async (request, reply) => {
      reply.header("x-request-id", String(request.id));
    });
    await registerManagementApiRoutes(managementApi, options);
  });
}

export function managementOperationForRequest(request: FastifyRequest): ManagementHttpOperation {
  const operationId = request.routeOptions.config.managementOperationId;
  return typeof operationId === "string"
    ? parseManagementHttpOperation(operationId)
    : "managementFrontend";
}

async function registerManagementApiRoutes(
  fastify: FastifyInstance,
  options: SiteControllerOptions,
): Promise<void> {
  const auditStates = new WeakMap<FastifyRequest, ControllerAuditState>();
  const routes = fastify.withTypeProvider<ZodTypeProvider>();
  await fastify.register(multipart, {
    attachFieldsToBody: false,
    throwFileSizeLimit: true,
    limits: {
      fieldSize: MAX_FIELD_BYTES,
      fields: MAX_MULTIPART_FIELDS,
      files: MAX_MULTIPART_FILES,
      parts: MAX_MULTIPART_PARTS,
      fileSize: options.maxUploadBytes,
    },
  });

  fastify.setValidatorCompiler(validatorCompiler);
  fastify.setSerializerCompiler(serializerCompiler);

  fastify.addHook("onRequest", async (request) => {
    const state = controllerAuditStateForRequest(request, options);
    if (state !== null) auditStates.set(request, state);
  });

  fastify.setErrorHandler(async (error: unknown, request, reply) => {
    if (!hasManagementOperationId(request)) {
      throw error;
    }
    await handleControllerError(
      error,
      request,
      reply,
      options.maxUploadBytes,
      options.requestObserver,
      (errorCode) => {
        const state = auditStates.get(request);
        if (
          state === undefined ||
          state.serviceStarted ||
          options.auditAttemptObserver === undefined
        ) {
          return;
        }
        options.auditAttemptObserver.recordOnce(state.token, {
          ...state.intent,
          outcome: errorCode === "INTERNAL_ERROR" ? "failed" : "rejected",
          errorCode,
          resourceType: "site",
        } as AuditAttemptInput);
      },
    );
  });

  routes.route({
    method: getHealthRoute.method,
    url: getHealthRoute.url,
    schema: routeSchema(getHealthRoute),
    config: routeConfig(getHealthRoute),
    handler: async (request, reply) => {
      try {
        await options.healthCheck();
        return sendSuccess(reply, getHealthRoute, { status: "ok" });
      } catch (error: unknown) {
        options.requestObserver?.noteError(request, {
          error,
          errorCode: "INTERNAL_ERROR",
          statusCode: 503,
          component: "database",
        });
        return sendError(
          reply,
          getHealthRoute,
          "INTERNAL_ERROR",
          "Service unavailable",
        );
      }
    },
  });

  routes.route({
    method: listAuditEventsRoute.method,
    url: listAuditEventsRoute.url,
    schema: routeSchema(listAuditEventsRoute),
    config: routeConfig(listAuditEventsRoute),
    handler: async (request, reply) => {
      if (options.auditQueryService === undefined) {
        throw new Error("Audit query service is unavailable");
      }
      const query = parseRequestInput(
        listAuditEventsRoute.querystring,
        request.query,
      );
      return sendSuccess(
        reply,
        listAuditEventsRoute,
        options.auditQueryService.list(query),
      );
    },
  });

  routes.route({
    method: listSitesRoute.method,
    url: listSitesRoute.url,
    schema: routeSchema(listSitesRoute),
    config: routeConfig(listSitesRoute),
    handler: async (_request, reply) => {
      return sendSuccess(
        reply,
        listSitesRoute,
        options.queryService.listSites(),
      );
    },
  });

  routes.route({
    method: createSiteRoute.method,
    url: createSiteRoute.url,
    schema: routeSchema(createSiteRoute),
    validatorCompiler: streamingMultipartValidatorCompiler,
    config: routeConfig(createSiteRoute),
    handler: async (request, reply) => {
      const { fields, upload } = await stageMultipartUpload(
        request,
        multipartFieldNames(createSiteRoute),
        createSiteRoute.multipart.artifactField,
        options.multipartStagingDirectory,
        options.maxUploadBytes,
        options.requestObserver,
      );
      try {
        const parsedFields = parseRequestInput(
          createSiteRoute.multipart.fields,
          fields,
        );
        const response = await withStagedReadStream(upload, async (stream) => {
          markServiceStarted(auditStates, request);
          return await options.publishingService.createSite({
            ...(parsedFields.name === undefined
              ? {}
              : { name: parsedFields.name }),
            ...(parsedFields.slug === undefined
              ? {}
              : { slug: parsedFields.slug }),
            ...(parsedFields.label === undefined
              ? {}
              : { label: parsedFields.label }),
            ...(parsedFields.forever === "true"
              ? { retention: { mode: "forever" as const } }
              : parsedFields.retentionDays === undefined
                ? {}
                : {
                    retention: {
                      mode: "finite" as const,
                      days: Number(parsedFields.retentionDays),
                    },
                  }),
            upload: { filename: upload.filename, stream },
          });
        });
        return sendSuccess(reply, createSiteRoute, response);
      } finally {
        await removeStagedUpload(upload, request, options.requestObserver);
      }
    },
  });

  routes.route({
    method: getSiteBySlugRoute.method,
    url: getSiteBySlugRoute.url,
    schema: routeSchema(getSiteBySlugRoute),
    config: routeConfig(getSiteBySlugRoute),
    handler: async (request, reply) => {
      const { slug } = parseRequestInput(
        getSiteBySlugRoute.params,
        request.params,
      );
      return sendSuccess(
        reply,
        getSiteBySlugRoute,
        options.queryService.getSiteBySlug(slug),
      );
    },
  });

  routes.route({
    method: getSiteRoute.method,
    url: getSiteRoute.url,
    schema: routeSchema(getSiteRoute),
    config: routeConfig(getSiteRoute),
    handler: async (request, reply) => {
      const { siteId } = parseRequestInput(getSiteRoute.params, request.params);
      return sendSuccess(
        reply,
        getSiteRoute,
        options.queryService.getSite(siteId),
      );
    },
  });

  routes.route({
    method: createDeploymentRoute.method,
    url: createDeploymentRoute.url,
    schema: routeSchema(createDeploymentRoute),
    validatorCompiler: streamingMultipartValidatorCompiler,
    config: routeConfig(createDeploymentRoute),
    handler: async (request, reply) => {
      const { siteId } = parseRequestInput(
        createDeploymentRoute.params,
        request.params,
      );
      const { fields, upload } = await stageMultipartUpload(
        request,
        multipartFieldNames(createDeploymentRoute),
        createDeploymentRoute.multipart.artifactField,
        options.multipartStagingDirectory,
        options.maxUploadBytes,
        options.requestObserver,
      );
      try {
        const parsedFields = parseRequestInput(
          createDeploymentRoute.multipart.fields,
          fields,
        );
        const response = await withStagedReadStream(upload, async (stream) => {
          markServiceStarted(auditStates, request);
          return await options.publishingService.publishDeployment(siteId, {
            upload: { filename: upload.filename, stream },
            ...(parsedFields.label === undefined
              ? {}
              : { label: parsedFields.label }),
            expectedActiveDeploymentId: parsedFields.expectedActiveDeploymentId,
            force: parsedFields.force === "true",
          });
        });
        return sendSuccess(reply, createDeploymentRoute, response);
      } finally {
        await removeStagedUpload(upload, request, options.requestObserver);
      }
    },
  });

  routes.route({
    method: rollbackSiteRoute.method,
    url: rollbackSiteRoute.url,
    schema: routeSchema(rollbackSiteRoute),
    config: routeConfig(rollbackSiteRoute),
    handler: async (request, reply) => {
      const { siteId } = parseRequestInput(
        rollbackSiteRoute.params,
        request.params,
      );
      const { deploymentId } = parseRequestInput(
        rollbackSiteRoute.body,
        request.body,
      );
      markServiceStarted(auditStates, request);
      const response = await options.publishingService.rollback(
        siteId,
        deploymentId,
      );
      return sendSuccess(reply, rollbackSiteRoute, response);
    },
  });

  routes.route({
    method: updateSiteRetentionRoute.method,
    url: updateSiteRetentionRoute.url,
    schema: routeSchema(updateSiteRetentionRoute),
    config: routeConfig(updateSiteRetentionRoute),
    handler: async (request, reply) => {
      requireJsonContentType(request);
      const { siteId } = parseRequestInput(
        updateSiteRetentionRoute.params,
        request.params,
      );
      const policy = parseRequestInput(
        updateSiteRetentionRoute.body,
        request.body,
      );
      markServiceStarted(auditStates, request);
      const response = await options.retentionService.updatePolicy(
        siteId,
        policy,
      );
      return sendSuccess(reply, updateSiteRetentionRoute, response);
    },
  });

  routes.route({
    method: restoreSiteRoute.method,
    url: restoreSiteRoute.url,
    schema: routeSchema(restoreSiteRoute),
    config: routeConfig(restoreSiteRoute),
    handler: async (request, reply) => {
      requireEmptyBody(request);
      const { siteId } = parseRequestInput(
        restoreSiteRoute.params,
        request.params,
      );
      markServiceStarted(auditStates, request);
      const response = await options.retentionService.restore(siteId);
      return sendSuccess(reply, restoreSiteRoute, response);
    },
  });

  routes.route({
    method: deleteSiteRoute.method,
    url: deleteSiteRoute.url,
    schema: routeSchema(deleteSiteRoute),
    config: routeConfig(deleteSiteRoute),
    handler: async (request, reply) => {
      const { siteId } = parseRequestInput(
        deleteSiteRoute.params,
        request.params,
      );
      markServiceStarted(auditStates, request);
      await options.publishingService.deleteSite(siteId);
      return sendSuccess(reply, deleteSiteRoute, undefined);
    },
  });
}

async function withStagedReadStream<T>(
  upload: StagedUpload,
  operation: (stream: ReadStream) => Promise<T>,
): Promise<T> {
  const stream = createReadStream(upload.path);
  try {
    return await operation(stream);
  } finally {
    await closeReadStream(stream);
  }
}

async function closeReadStream(stream: ReadStream): Promise<void> {
  if (stream.closed) {
    return;
  }
  await new Promise<void>((resolve) => {
    stream.once("close", resolve);
    stream.destroy();
    if (stream.closed) {
      resolve();
    }
  });
}

async function stageMultipartUpload(
  request: FastifyRequest,
  expectedFields: readonly string[],
  artifactField: string,
  stagingDirectory: string | undefined,
  maxUploadBytes: number,
  requestObserver: RequestObserver | undefined,
): Promise<{ fields: Record<string, string>; upload: StagedUpload }> {
  const fields: Record<string, string> = {};
  const seenFields = new Set<string>();
  let upload: StagedUpload | undefined;
  let validationError: RequestInputError | undefined;

  try {
    for await (const part of request.parts()) {
      if (part.type === "field") {
        if (
          !expectedFields.includes(part.fieldname) ||
          seenFields.has(part.fieldname)
        ) {
          validationError ??= new RequestInputError(
            "INVALID_INPUT",
            `Unexpected or duplicate multipart field '${part.fieldname}'`,
          );
          continue;
        }
        seenFields.add(part.fieldname);
        if (part.valueTruncated || typeof part.value !== "string") {
          validationError ??= new RequestInputError(
            "INVALID_INPUT",
            `Multipart field '${part.fieldname}' is invalid`,
          );
          continue;
        }
        fields[part.fieldname] = part.value;
        continue;
      }

      if (part.fieldname !== artifactField || upload !== undefined) {
        part.file.resume();
        validationError ??= new RequestInputError(
          "INVALID_INPUT",
          `Unexpected or duplicate multipart file '${part.fieldname}'`,
        );
        continue;
      }

      upload = await writeStagedUpload(
        part.filename,
        part.file,
        stagingDirectory,
      );
      if (part.file.truncated) {
        validationError ??= uploadLimitError(maxUploadBytes);
      }
    }
  } catch (error: unknown) {
    if (upload !== undefined) {
      await removeStagedUpload(upload, request, requestObserver);
    }
    throw mapMultipartError(error, maxUploadBytes);
  }

  if (validationError === undefined && upload === undefined) {
    validationError = new RequestInputError(
      "INVALID_INPUT",
      `Missing multipart file '${artifactField}'`,
    );
  }

  if (validationError !== undefined || upload === undefined) {
    if (upload !== undefined) {
      await removeStagedUpload(upload, request, requestObserver);
    }
    throw (
      validationError ??
      new RequestInputError(
        "INVALID_INPUT",
        `Missing multipart file '${artifactField}'`,
      )
    );
  }

  return { fields, upload };
}

async function writeStagedUpload(
  filename: string,
  stream: Readable,
  stagingDirectory: string | undefined,
): Promise<StagedUpload> {
  const stagingRoot = stagingDirectory ?? tmpdir();
  await mkdir(stagingRoot, { recursive: true });
  const directory = await mkdtemp(join(stagingRoot, "static-html-upload-"));
  const filePath = join(directory, "upload.bin");
  try {
    const fileHandle = await open(filePath, "wx", 0o600);
    let position = 0;
    try {
      for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesWritten } = await fileHandle.write(
            buffer,
            offset,
            buffer.length - offset,
            position,
          );
          if (bytesWritten === 0) {
            throw new Error("Could not write multipart upload bytes");
          }
          offset += bytesWritten;
          position += bytesWritten;
        }
      }
      await fileHandle.sync();
    } finally {
      await fileHandle.close();
    }
    return { filename, path: filePath, directory };
  } catch (error: unknown) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function removeStagedUpload(
  upload: StagedUpload,
  request: FastifyRequest,
  requestObserver: RequestObserver | undefined,
): Promise<void> {
  try {
    await rm(upload.directory, { recursive: true, force: true });
  } catch (error: unknown) {
    requestObserver?.writeFailure(request, {
      component: "storage",
      event: "storage.cleanup.failed",
      diagnostic: "CLEANUP_FAILED",
      retryable: true,
      error,
    });
  }
}

function uploadLimitError(maxUploadBytes: number): RequestInputError {
  return new RequestInputError(
    "LIMIT_EXCEEDED",
    `Upload exceeds the maximum size of ${maxUploadBytes} bytes`,
    { limit: "uploadBytes", maximum: maxUploadBytes },
  );
}

function mapMultipartError(error: unknown, maxUploadBytes: number): unknown {
  if (!(error instanceof Error)) {
    return error;
  }
  const code = (error as ErrorWithCode).code;
  if (code === "FST_REQ_FILE_TOO_LARGE") {
    return uploadLimitError(maxUploadBytes);
  }
  if (code === "FST_MP_PREMATURE_CLOSE") {
    return new RequestInputError(
      "INVALID_ARTIFACT",
      "Upload stream was truncated",
    );
  }
  if (code === "ERR_STREAM_PREMATURE_CLOSE") {
    return new RequestInputError(
      "INVALID_ARTIFACT",
      "Upload stream was truncated",
    );
  }
  if (error.message.includes("terminated early")) {
    return new RequestInputError(
      "INVALID_ARTIFACT",
      "Upload stream was truncated",
    );
  }
  if (
    code === "FST_INVALID_MULTIPART_CONTENT_TYPE" ||
    code === "FST_PARTS_LIMIT" ||
    code === "FST_FILES_LIMIT" ||
    code === "FST_FIELDS_LIMIT" ||
    code === "FST_PROTO_VIOLATION"
  ) {
    return new RequestInputError(
      "INVALID_INPUT",
      "Multipart request is invalid",
    );
  }
  return error;
}

function parseRequestInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new RequestInputError("INVALID_INPUT", "Request input is invalid");
  }
  return parsed.data;
}

function requireJsonContentType(request: FastifyRequest): void {
  const contentType = request.headers["content-type"];
  if (
    typeof contentType !== "string" ||
    !/^application\/json(?:\s*;|$)/iu.test(contentType)
  ) {
    throw new RequestInputError(
      "INVALID_INPUT",
      "Content-Type must be application/json",
    );
  }
}

function requireEmptyBody(request: FastifyRequest): void {
  if (request.body !== undefined) {
    throw new RequestInputError(
      "INVALID_INPUT",
      "Restore request must not include a body",
    );
  }
}

async function handleControllerError(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
  maxUploadBytes: number,
  requestObserver: RequestObserver | undefined,
  recordAuditAttempt: (errorCode: ErrorCode) => void,
): Promise<void> {
  const route = routeForRequest(request);
  if (error instanceof RequestInputError) {
    recordAuditAttempt(error.code);
    requestObserver?.noteError(request, {
      error,
      errorCode: error.code,
      statusCode:
        error.code === "LIMIT_EXCEEDED"
          ? 413
          : error.code === "INVALID_ARTIFACT"
            ? 422
            : 400,
    });
    await sendError(reply, route, error.code, error.message, error.details);
    return;
  }
  if (hasZodFastifySchemaValidationErrors(error)) {
    recordAuditAttempt("INVALID_INPUT");
    requestObserver?.noteError(request, {
      error,
      errorCode: "INVALID_INPUT",
      statusCode: 400,
    });
    await sendError(reply, route, "INVALID_INPUT", "Request input is invalid");
    return;
  }
  if (error instanceof DomainError) {
    const documentedStatus = errorStatusForRoute(route, error.code);
    if (documentedStatus !== undefined) {
      recordAuditAttempt(error.code);
      requestObserver?.noteError(request, {
        error,
        errorCode: error.code,
        statusCode: documentedStatus,
      });
      await sendError(reply, route, error.code, error.message, error.details);
      return;
    }
    requestObserver?.noteError(request, {
      error,
      errorCode: "INTERNAL_ERROR",
      statusCode: 500,
    });
    recordAuditAttempt("INTERNAL_ERROR");
    await sendError(reply, route, "INTERNAL_ERROR", "Internal server error");
    return;
  }

  const mappedMultipartError = mapMultipartError(error, maxUploadBytes);
  if (mappedMultipartError instanceof RequestInputError) {
    await handleControllerError(
      mappedMultipartError,
      request,
      reply,
      maxUploadBytes,
      requestObserver,
      recordAuditAttempt,
    );
    return;
  }

  if (
    error instanceof Error &&
    ((error as ErrorWithCode).code === "FST_ERR_CTP_EMPTY_JSON_BODY" ||
      (error as ErrorWithCode).code === "FST_ERR_CTP_INVALID_JSON_BODY" ||
      (error as ErrorWithCode).code === "FST_ERR_CTP_INVALID_MEDIA_TYPE")
  ) {
    recordAuditAttempt("INVALID_INPUT");
    requestObserver?.noteError(request, {
      error,
      errorCode: "INVALID_INPUT",
      statusCode: 400,
    });
    await sendError(reply, route, "INVALID_INPUT", "Request input is invalid");
    return;
  }

  requestObserver?.noteError(request, {
    error,
    errorCode: "INTERNAL_ERROR",
    statusCode: 500,
  });
  recordAuditAttempt("INTERNAL_ERROR");
  await sendError(reply, route, "INTERNAL_ERROR", "Internal server error");
}

function markServiceStarted(
  states: WeakMap<FastifyRequest, ControllerAuditState>,
  request: FastifyRequest,
): void {
  const state = states.get(request);
  if (state !== undefined) state.serviceStarted = true;
}

function controllerAuditStateForRequest(
  request: FastifyRequest,
  options: SiteControllerOptions,
): ControllerAuditState | null {
  const context = options.requestObserver?.contextFor?.(request) ?? null;
  if (context === null) return null;
  const siteId = siteIdFromRequest(request);
  const identity = {
    occurredAt: Date.now(),
    requestId: context.requestId,
    correlationId: context.correlationId,
    actor: context.actor,
  };
  const operation = request.routeOptions.config.managementOperationId;
  const intent =
    operation === createSiteRoute.operationId
      ? {
          ...identity,
          action: "site.created" as const,
          resourceId: null,
          metadata: { siteId: null, isSystem: false as const },
        }
      : operation === createDeploymentRoute.operationId
        ? {
            ...identity,
            action: "deployment.published" as const,
            resourceId: siteId,
            metadata: {
              siteId,
              expectedActiveDeploymentId: null,
              actualActiveDeploymentId: null,
              isSystem: false,
            },
          }
        : operation === rollbackSiteRoute.operationId
          ? {
              ...identity,
              action: "deployment.rolled_back" as const,
              resourceId: siteId,
              metadata: {
                siteId,
                deploymentId: null,
                expectedActiveDeploymentId: null,
                actualActiveDeploymentId: null,
                isSystem: false,
              },
            }
          : operation === updateSiteRetentionRoute.operationId
            ? {
                ...identity,
                action: "retention.changed" as const,
                resourceId: siteId,
                metadata: {
                  siteId,
                  retentionDays: null,
                  isSystem: false,
                },
              }
            : operation === restoreSiteRoute.operationId
              ? {
                  ...identity,
                  action: "site.restored" as const,
                  resourceId: siteId,
                  metadata: { siteId, isSystem: false },
                }
              : operation === deleteSiteRoute.operationId
                ? {
                    ...identity,
                    action: "site.deleted" as const,
                    resourceId: siteId,
                    metadata: { siteId, isSystem: false },
                  }
                : null;
  return intent === null
    ? null
    : { token: createAuditAttemptToken(), serviceStarted: false, intent };
}

function siteIdFromRequest(request: FastifyRequest): string | null {
  const params = request.params as { siteId?: unknown };
  const parsed = siteIdSchema.safeParse(params.siteId);
  return parsed.success ? parsed.data : null;
}

function streamingMultipartValidatorCompiler<SchemaCompiler>(
  context: Parameters<FastifySchemaCompiler<SchemaCompiler>>[0],
): ReturnType<FastifySchemaCompiler<SchemaCompiler>> {
  if (context.httpPart === "body") {
    return (value) => ({ value });
  }
  return validatorCompiler({
    ...context,
    schema: context.schema as unknown as z.ZodType,
  });
}

function routeConfig(
  contract: ManagementRouteContract,
): Record<string, string> {
  return { [MANAGEMENT_OPERATION_CONFIG_KEY]: contract.operationId };
}

function routeForRequest(request: FastifyRequest): ManagementRouteContract {
  const operationId = request.routeOptions.config.managementOperationId;
  if (typeof operationId !== "string") {
    throw new TypeError("Management route is missing its operation ID");
  }
  const contract = managementRouteForOperationId(operationId);
  if (contract === undefined) {
    throw new TypeError(`Unknown management operation '${operationId}'`);
  }
  return contract;
}

function hasManagementOperationId(request: FastifyRequest): boolean {
  return typeof request.routeOptions.config.managementOperationId === "string";
}

function sendSuccess(
  reply: FastifyReply,
  contract: ManagementRouteContract,
  value: unknown,
): FastifyReply {
  const status = contract.success.status;
  const body = responseSchemaForStatus(contract, status).parse(value);
  return reply.status(status).send(body);
}

async function sendError(
  reply: FastifyReply,
  contract: ManagementRouteContract,
  code: ErrorCode,
  message: string,
  details: Record<string, string | number> = {},
): Promise<void> {
  const status = errorStatusForRoute(contract, code);
  if (status === undefined) {
    throw new TypeError(
      `Operation '${contract.operationId}' does not declare error '${code}'`,
    );
  }
  const body = responseSchemaForStatus(contract, status).parse({
    error: {
      code,
      message,
      details,
    },
  });
  await reply.status(status).send(body);
}
