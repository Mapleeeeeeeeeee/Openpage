import { randomUUID } from "node:crypto";
import { constants as filesystemConstants, createWriteStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { SourceKind } from "@static-html-publishing/contracts";
import {
  DEFAULT_UPLOAD_POLICY,
  type UploadPolicy,
  validateUploadPolicy,
} from "./upload-policy.js";
import { extractZip, ZipValidationError } from "./zip-extractor.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type UploadStream = {
  stream: NodeJS.ReadableStream;
  filename: string;
};

export type PreparedDeployment = {
  operationId: string;
  contentDirectory: string;
  sourceKind: SourceKind;
  sourceFilename: string;
  fileCount: number;
  totalBytes: number;
};

export type ArtifactStorageErrorCode = "LIMIT_EXCEEDED" | "INVALID_ARTIFACT";

export class ArtifactStorageError extends Error {
  constructor(
    readonly code: ArtifactStorageErrorCode,
    message: string,
    readonly details?: Record<string, string | number>,
  ) {
    super(message);
    this.name = "ArtifactStorageError";
  }
}

export interface ArtifactStorage {
  prepareUpload(input: UploadStream): Promise<PreparedDeployment>;
  promote(
    prepared: PreparedDeployment,
    siteId: string,
    deploymentId: string,
  ): Promise<void>;
  discard(operationId: string): Promise<void>;
  removeDeployment(siteId: string, deploymentId: string): Promise<void>;
  removeSite(siteId: string): Promise<void>;
  reconcile(referencedDeployments: ReadonlySet<string>): Promise<void>;
}

export type FilesystemArtifactStorageOptions = {
  dataDirectory: string;
  uploadPolicy?: UploadPolicy;
  generateOperationId?: () => string;
};

function assertUuid(value: string, fieldName: string): void {
  if (!UUID_PATTERN.test(value)) {
    throw new TypeError(`${fieldName} must be a UUID`);
  }
}

function sourceKindForFilename(filename: string): SourceKind {
  if (
    filename.length === 0 ||
    filename.length > 255 ||
    filename.includes("\0")
  ) {
    throw new ArtifactStorageError(
      "INVALID_ARTIFACT",
      "Source filename is invalid",
    );
  }
  const extension = path.extname(filename).toLowerCase();
  if (extension === ".html") {
    return "html";
  }
  if (extension === ".zip") {
    return "zip";
  }
  throw new ArtifactStorageError(
    "INVALID_ARTIFACT",
    "Only .html and .zip uploads are supported",
  );
}

async function syncFile(filePath: string): Promise<void> {
  const fileHandle = await open(filePath, "r");
  try {
    await fileHandle.sync();
  } finally {
    await fileHandle.close();
  }
}

async function writeUpload(
  source: NodeJS.ReadableStream,
  destination: string,
  maxUploadBytes: number,
): Promise<number> {
  let byteCount = 0;
  const byteCounter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      byteCount += chunk.length;
      if (byteCount > maxUploadBytes) {
        callback(
          new ArtifactStorageError(
            "LIMIT_EXCEEDED",
            `Upload exceeds the maximum size of ${maxUploadBytes} bytes`,
            { limit: "uploadBytes", maximum: maxUploadBytes },
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });
  await pipeline(
    source,
    byteCounter,
    createWriteStream(destination, { flags: "wx", mode: 0o600 }),
  );
  await syncFile(destination);
  return byteCount;
}

export function deploymentStorageKey(
  siteId: string,
  deploymentId: string,
): string {
  assertUuid(siteId, "siteId");
  assertUuid(deploymentId, "deploymentId");
  return `${siteId}/${deploymentId}`;
}

export class FilesystemArtifactStorage implements ArtifactStorage {
  readonly #artifactsDirectory: string;
  readonly #tmpDirectory: string;
  readonly #trashDirectory: string;
  readonly #policy: UploadPolicy;
  readonly #generateOperationId: () => string;

  constructor(options: FilesystemArtifactStorageOptions) {
    this.#artifactsDirectory = path.resolve(options.dataDirectory, "artifacts");
    this.#tmpDirectory = path.resolve(options.dataDirectory, "tmp");
    this.#trashDirectory = path.resolve(options.dataDirectory, "trash");
    this.#policy = options.uploadPolicy ?? DEFAULT_UPLOAD_POLICY;
    this.#generateOperationId = options.generateOperationId ?? randomUUID;
    validateUploadPolicy(this.#policy);
  }

  async prepareUpload(input: UploadStream): Promise<PreparedDeployment> {
    const sourceKind = sourceKindForFilename(input.filename);
    const operationId = this.#generateOperationId();
    assertUuid(operationId, "operationId");
    const operationDirectory = this.#operationDirectory(operationId);
    const uploadPath = path.join(operationDirectory, "upload.bin");
    const contentDirectory = path.join(operationDirectory, "content");

    await mkdir(this.#tmpDirectory, { recursive: true, mode: 0o700 });
    await mkdir(operationDirectory, { recursive: false, mode: 0o700 });
    try {
      const uploadBytes = await writeUpload(
        input.stream,
        uploadPath,
        this.#policy.maxUploadBytes,
      );
      await mkdir(contentDirectory, { mode: 0o700 });

      if (sourceKind === "html") {
        if (
          uploadBytes > this.#policy.maxFileBytes ||
          uploadBytes > this.#policy.maxExtractedBytes
        ) {
          const isSingleFileLimit = uploadBytes > this.#policy.maxFileBytes;
          const maximum = isSingleFileLimit
            ? this.#policy.maxFileBytes
            : this.#policy.maxExtractedBytes;
          const limit = isSingleFileLimit
            ? "singleFileBytes"
            : "extractedBytes";
          throw new ArtifactStorageError(
            "LIMIT_EXCEEDED",
            isSingleFileLimit
              ? `HTML file exceeds the single-file size limit of ${maximum} bytes`
              : `HTML file exceeds the total extracted size limit of ${maximum} bytes`,
            { limit, maximum },
          );
        }
        const indexPath = path.join(contentDirectory, "index.html");
        await copyFile(
          uploadPath,
          indexPath,
          filesystemConstants.COPYFILE_EXCL,
        );
        await syncFile(indexPath);
        return {
          operationId,
          contentDirectory,
          sourceKind,
          sourceFilename: input.filename,
          fileCount: 1,
          totalBytes: uploadBytes,
        };
      }

      const extracted = await extractZip(
        uploadPath,
        contentDirectory,
        this.#policy,
      );
      return {
        operationId,
        contentDirectory,
        sourceKind,
        sourceFilename: input.filename,
        ...extracted,
      };
    } catch (error: unknown) {
      await rm(operationDirectory, { recursive: true, force: true });
      if (error instanceof ArtifactStorageError) {
        throw error;
      }
      if (error instanceof ZipValidationError) {
        throw new ArtifactStorageError(
          error.failure === "limit" ? "LIMIT_EXCEEDED" : "INVALID_ARTIFACT",
          error.message,
          error.details,
        );
      }
      throw error;
    }
  }

  async promote(
    prepared: PreparedDeployment,
    siteId: string,
    deploymentId: string,
  ): Promise<void> {
    assertUuid(prepared.operationId, "operationId");
    assertUuid(siteId, "siteId");
    assertUuid(deploymentId, "deploymentId");
    const expectedContentDirectory = path.join(
      this.#operationDirectory(prepared.operationId),
      "content",
    );
    if (path.resolve(prepared.contentDirectory) !== expectedContentDirectory) {
      throw new TypeError(
        "Prepared content directory does not belong to the operation",
      );
    }

    const siteDirectory = path.join(this.#artifactsDirectory, siteId);
    const deploymentDirectory = path.join(siteDirectory, deploymentId);
    await mkdir(siteDirectory, { recursive: true, mode: 0o700 });
    try {
      await lstat(deploymentDirectory);
      throw new Error(`Deployment directory already exists: ${deploymentId}`);
    } catch (error: unknown) {
      if (!isMissingPathError(error)) {
        throw error;
      }
    }
    await rename(expectedContentDirectory, deploymentDirectory);
  }

  async discard(operationId: string): Promise<void> {
    assertUuid(operationId, "operationId");
    await rm(this.#operationDirectory(operationId), {
      recursive: true,
      force: true,
    });
  }

  async removeDeployment(siteId: string, deploymentId: string): Promise<void> {
    assertUuid(siteId, "siteId");
    assertUuid(deploymentId, "deploymentId");
    const siteDirectory = path.join(this.#artifactsDirectory, siteId);
    await rm(path.join(siteDirectory, deploymentId), {
      recursive: true,
      force: true,
    });

    try {
      if ((await readdir(siteDirectory)).length === 0) {
        await rmdir(siteDirectory);
      }
    } catch (error: unknown) {
      if (!hasErrorCode(error, "ENOENT") && !hasErrorCode(error, "ENOTEMPTY")) {
        throw error;
      }
    }
  }

  async removeSite(siteId: string): Promise<void> {
    assertUuid(siteId, "siteId");
    await rm(path.join(this.#artifactsDirectory, siteId), {
      recursive: true,
      force: true,
    });
  }

  async reconcile(referencedDeployments: ReadonlySet<string>): Promise<void> {
    await Promise.all([
      mkdir(this.#artifactsDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.#tmpDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.#trashDirectory, { recursive: true, mode: 0o700 }),
    ]);

    await this.#clearDirectory(this.#tmpDirectory);
    await this.#clearDirectory(this.#trashDirectory);

    const sites = await readdir(this.#artifactsDirectory, {
      withFileTypes: true,
    });
    for (const site of sites) {
      const sitePath = path.join(this.#artifactsDirectory, site.name);
      if (!site.isDirectory() || !UUID_PATTERN.test(site.name)) {
        await rm(sitePath, { recursive: true, force: true });
        continue;
      }

      const deployments = await readdir(sitePath, { withFileTypes: true });
      for (const deployment of deployments) {
        const deploymentPath = path.join(sitePath, deployment.name);
        const key = `${site.name}/${deployment.name}`;
        if (
          !deployment.isDirectory() ||
          !UUID_PATTERN.test(deployment.name) ||
          !referencedDeployments.has(key)
        ) {
          await rm(deploymentPath, { recursive: true, force: true });
        }
      }

      if ((await readdir(sitePath)).length === 0) {
        await rm(sitePath, { recursive: true, force: true });
      }
    }
  }

  #operationDirectory(operationId: string): string {
    return path.join(this.#tmpDirectory, operationId);
  }

  async #clearDirectory(directory: string): Promise<void> {
    const entries = await readdir(directory);
    await Promise.all(
      entries.map((entry) =>
        rm(path.join(directory, entry), { recursive: true, force: true }),
      ),
    );
  }
}

function isMissingPathError(error: unknown): error is NodeJS.ErrnoException {
  return hasErrorCode(error, "ENOENT");
}

function hasErrorCode(
  error: unknown,
  code: string,
): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}
