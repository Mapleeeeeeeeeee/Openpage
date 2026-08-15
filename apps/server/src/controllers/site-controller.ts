import { createReadStream, type ReadStream } from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";

import multipart from "@fastify/multipart";
import {
  createSiteFieldsSchema,
  errorResponseSchema,
  healthResponseSchema,
  rollbackRequestSchema,
  siteDetailResponseSchema,
  siteIdParamsSchema,
  siteListResponseSchema,
  updateRetentionRequestSchema,
  type ErrorCode,
} from "@static-html-publishing/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import { DomainError } from "../domain/errors.js";
import type { PublishingService } from "../services/publishing-service.js";
import type { SiteQueryService } from "../services/site-query-service.js";
import type { SiteRetentionService } from "../services/site-retention-service.js";

const MAX_MULTIPART_FIELDS = 10;
const MAX_MULTIPART_FILES = 10;
const MAX_MULTIPART_PARTS = 20;
const MAX_FIELD_BYTES = 1024;

type ErrorWithCode = Error & { code?: string };

export type SiteControllerOptions = {
  publishingService: Pick<
    PublishingService,
    "createSite" | "publishDeployment" | "rollback" | "deleteSite"
  >;
  queryService: Pick<SiteQueryService, "listSites" | "getSite">;
  retentionService: Pick<SiteRetentionService, "updatePolicy" | "restore">;
  healthCheck: () => void | Promise<void>;
  maxUploadBytes: number;
  multipartStagingDirectory?: string;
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
    readonly details?: Record<string, string | number>,
  ) {
    super(message);
    this.name = "RequestInputError";
  }
}

export async function registerSiteController(
  fastify: FastifyInstance,
  options: SiteControllerOptions,
): Promise<void> {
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

  fastify.setErrorHandler(async (error: unknown, request, reply) => {
    await handleControllerError(error, request, reply, options.maxUploadBytes);
  });

  fastify.get("/health", async (request, reply) => {
    try {
      await options.healthCheck();
      return reply.status(200).send(healthResponseSchema.parse({ status: "ok" }));
    } catch (error: unknown) {
      request.log.error(
        { err: error, requestId: request.id },
        "Management health check failed",
      );
      return sendError(reply, 503, "INTERNAL_ERROR", "Service unavailable");
    }
  });

  fastify.get("/api/sites", async (_request, reply) => {
    const response = siteListResponseSchema.parse(options.queryService.listSites());
    return reply.status(200).send(response);
  });

  fastify.post("/api/sites", async (request, reply) => {
    const { fields, upload } = await stageMultipartUpload(
      request,
      ["name", "slug"],
      options.multipartStagingDirectory,
      options.maxUploadBytes,
    );
    try {
      const parsedFields = parseRequestInput(createSiteFieldsSchema, fields);
      const response = await withStagedReadStream(upload, async (stream) =>
        await options.publishingService.createSite({
          ...parsedFields,
          upload: { filename: upload.filename, stream },
        }),
      );
      return reply.status(201).send(siteDetailResponseSchema.parse(response));
    } finally {
      await removeStagedUpload(upload, request);
    }
  });

  fastify.get("/api/sites/:siteId", async (request, reply) => {
    const { siteId } = parseRequestInput(siteIdParamsSchema, request.params);
    const response = siteDetailResponseSchema.parse(options.queryService.getSite(siteId));
    return reply.status(200).send(response);
  });

  fastify.post("/api/sites/:siteId/deployments", async (request, reply) => {
    const { siteId } = parseRequestInput(siteIdParamsSchema, request.params);
    const { upload } = await stageMultipartUpload(
      request,
      [],
      options.multipartStagingDirectory,
      options.maxUploadBytes,
    );
    try {
      const response = await withStagedReadStream(upload, async (stream) =>
        await options.publishingService.publishDeployment(siteId, {
          filename: upload.filename,
          stream,
        }),
      );
      return reply.status(201).send(siteDetailResponseSchema.parse(response));
    } finally {
      await removeStagedUpload(upload, request);
    }
  });

  fastify.post("/api/sites/:siteId/rollback", async (request, reply) => {
    const { siteId } = parseRequestInput(siteIdParamsSchema, request.params);
    const { deploymentId } = parseRequestInput(rollbackRequestSchema, request.body);
    const response = await options.publishingService.rollback(siteId, deploymentId);
    return reply.status(200).send(siteDetailResponseSchema.parse(response));
  });

  fastify.patch("/api/sites/:siteId/retention", async (request, reply) => {
    requireJsonContentType(request);
    const { siteId } = parseRequestInput(siteIdParamsSchema, request.params);
    const policy = parseRequestInput(updateRetentionRequestSchema, request.body);
    const response = await options.retentionService.updatePolicy(siteId, policy);
    return reply.status(200).send(siteDetailResponseSchema.parse(response));
  });

  fastify.post("/api/sites/:siteId/restore", async (request, reply) => {
    requireEmptyBody(request);
    const { siteId } = parseRequestInput(siteIdParamsSchema, request.params);
    const response = await options.retentionService.restore(siteId);
    return reply.status(200).send(siteDetailResponseSchema.parse(response));
  });

  fastify.delete("/api/sites/:siteId", async (request, reply) => {
    const { siteId } = parseRequestInput(siteIdParamsSchema, request.params);
    await options.publishingService.deleteSite(siteId);
    return reply.status(204).send();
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
  stagingDirectory: string | undefined,
  maxUploadBytes: number,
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

      if (part.fieldname !== "artifact" || upload !== undefined) {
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
      await removeStagedUpload(upload, request);
    }
    throw mapMultipartError(error, maxUploadBytes);
  }

  if (validationError === undefined) {
    for (const fieldName of expectedFields) {
      if (!seenFields.has(fieldName)) {
        validationError = new RequestInputError(
          "INVALID_INPUT",
          `Missing multipart field '${fieldName}'`,
        );
        break;
      }
    }
  }
  if (validationError === undefined && upload === undefined) {
    validationError = new RequestInputError(
      "INVALID_INPUT",
      "Missing multipart file 'artifact'",
    );
  }

  if (validationError !== undefined || upload === undefined) {
    if (upload !== undefined) {
      await removeStagedUpload(upload, request);
    }
    throw (
      validationError ??
      new RequestInputError("INVALID_INPUT", "Missing multipart file 'artifact'")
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
): Promise<void> {
  try {
    await rm(upload.directory, { recursive: true, force: true });
  } catch (error: unknown) {
    request.log.warn(
      { err: error, requestId: request.id },
      "Multipart staging cleanup failed",
    );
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
    return new RequestInputError("INVALID_ARTIFACT", "Upload stream was truncated");
  }
  if (code === "ERR_STREAM_PREMATURE_CLOSE") {
    return new RequestInputError("INVALID_ARTIFACT", "Upload stream was truncated");
  }
  if (error.message.includes("terminated early")) {
    return new RequestInputError("INVALID_ARTIFACT", "Upload stream was truncated");
  }
  if (
    code === "FST_INVALID_MULTIPART_CONTENT_TYPE" ||
    code === "FST_PARTS_LIMIT" ||
    code === "FST_FILES_LIMIT" ||
    code === "FST_FIELDS_LIMIT" ||
    code === "FST_PROTO_VIOLATION"
  ) {
    return new RequestInputError("INVALID_INPUT", "Multipart request is invalid");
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
): Promise<void> {
  if (error instanceof RequestInputError) {
    const status =
      error.code === "LIMIT_EXCEEDED"
        ? 413
        : error.code === "INVALID_ARTIFACT"
          ? 422
          : 400;
    await sendError(reply, status, error.code, error.message, error.details);
    return;
  }
  if (error instanceof DomainError) {
    await sendError(
      reply,
      statusForDomainError(error.code),
      error.code,
      error.message,
      error.details,
    );
    return;
  }

  const mappedMultipartError = mapMultipartError(error, maxUploadBytes);
  if (mappedMultipartError instanceof RequestInputError) {
    await handleControllerError(mappedMultipartError, request, reply, maxUploadBytes);
    return;
  }

  if (
    error instanceof Error &&
    ((error as ErrorWithCode).code === "FST_ERR_CTP_EMPTY_JSON_BODY" ||
      (error as ErrorWithCode).code === "FST_ERR_CTP_INVALID_JSON_BODY" ||
      (error as ErrorWithCode).code === "FST_ERR_CTP_INVALID_MEDIA_TYPE")
  ) {
    await sendError(reply, 400, "INVALID_INPUT", "Request input is invalid");
    return;
  }

  request.log.error(
    { err: error, requestId: request.id },
    "Unexpected management API error",
  );
  await sendError(reply, 500, "INTERNAL_ERROR", "Internal server error");
}

function statusForDomainError(
  code: ErrorCode,
): 400 | 404 | 409 | 413 | 422 | 500 {
  switch (code) {
    case "SITE_NOT_FOUND":
    case "DEPLOYMENT_NOT_FOUND":
      return 404;
    case "SLUG_CONFLICT":
    case "SITE_EXPIRED":
    case "SITE_NOT_EXPIRED":
    case "SYSTEM_SITE_IMMUTABLE":
      return 409;
    case "LIMIT_EXCEEDED":
      return 413;
    case "INVALID_ARTIFACT":
      return 422;
    case "INVALID_INPUT":
      return 400;
    case "INTERNAL_ERROR":
      return 500;
  }
}

async function sendError(
  reply: FastifyReply,
  status: number,
  code: ErrorCode,
  message: string,
  details?: Record<string, string | number>,
): Promise<void> {
  const body = errorResponseSchema.parse({
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
  });
  await reply.status(status).send(body);
}
