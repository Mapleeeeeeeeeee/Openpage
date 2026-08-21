import { createWriteStream } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { openPromise } from "yauzl";

import {
  ArtifactEntryManifest,
  ArtifactPolicyError,
  validateZipEntryMetadata,
} from "@static-html-publishing/artifact-policy";

import { type UploadPolicy } from "./upload-policy.js";

export type ExtractedArtifact = {
  fileCount: number;
  totalBytes: number;
};

export type ZipValidationFailure = "invalid" | "limit";

export class ZipValidationError extends Error {
  constructor(
    readonly failure: ZipValidationFailure,
    message: string,
    readonly details?: Record<string, string | number>,
  ) {
    super(message);
    this.name = "ZipValidationError";
  }
}

async function writeEntry(
  source: NodeJS.ReadableStream,
  destination: string,
  maxFileBytes: number,
  maxExtractedBytes: number,
  remainingTotalBytes: number,
  onBytesWritten: (deltaBytes: number) => void,
): Promise<number> {
  let writtenBytes = 0;
  const byteCounter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      writtenBytes += chunk.length;
      if (writtenBytes > maxFileBytes) {
        callback(
          new ZipValidationError(
            "limit",
            `Archive file exceeds the single-file size limit of ${maxFileBytes} bytes`,
            { limit: "singleFileBytes", maximum: maxFileBytes },
          ),
        );
        return;
      }
      if (writtenBytes > remainingTotalBytes) {
        callback(
          new ZipValidationError(
            "limit",
            `Archive exceeds the total extracted size limit of ${maxExtractedBytes} bytes`,
            { limit: "extractedBytes", maximum: maxExtractedBytes },
          ),
        );
        return;
      }
      onBytesWritten(chunk.length);
      callback(null, chunk);
    },
  });

  await pipeline(
    source,
    byteCounter,
    createWriteStream(destination, { flags: "wx", mode: 0o600 }),
  );
  const fileHandle = await open(destination, "r");
  try {
    await fileHandle.sync();
  } finally {
    await fileHandle.close();
  }
  return writtenBytes;
}

export async function extractZip(
  archivePath: string,
  contentDirectory: string,
  policy: UploadPolicy,
  onBytesWritten: (deltaBytes: number) => void,
): Promise<ExtractedArtifact> {
  let zipFile;
  try {
    zipFile = await openPromise(archivePath, {
      strictFileNames: true,
      validateEntrySizes: true,
    });
  } catch (error: unknown) {
    throw new ZipValidationError(
      "invalid",
      error instanceof Error ? error.message : "Invalid ZIP archive",
    );
  }

  let entryCount = 0;
  let fileCount = 0;
  let totalBytes = 0;
  const manifest = new ArtifactEntryManifest(policy);

  try {
    for await (const entry of zipFile.eachEntry()) {
      entryCount += 1;
      if (entryCount > policy.maxArchiveEntries) {
        throw new ZipValidationError(
          "limit",
          `Archive exceeds the entry count limit of ${policy.maxArchiveEntries}`,
          { limit: "archiveEntries", maximum: policy.maxArchiveEntries },
        );
      }

      const entryKind = validateZipEntryMetadata(entry);
      const validatedPath = manifest.register(entry.fileName, entryKind);

      const destination = path.join(
        contentDirectory,
        ...validatedPath.segments,
      );
      if (entryKind === "directory") {
        await mkdir(destination, { recursive: true, mode: 0o700 });
        continue;
      }

      if (entry.uncompressedSize > policy.maxFileBytes) {
        throw new ZipValidationError(
          "limit",
          `Archive file exceeds the single-file size limit of ${policy.maxFileBytes} bytes`,
          { limit: "singleFileBytes", maximum: policy.maxFileBytes },
        );
      }
      if (entry.uncompressedSize > policy.maxExtractedBytes - totalBytes) {
        throw new ZipValidationError(
          "limit",
          `Archive exceeds the total extracted size limit of ${policy.maxExtractedBytes} bytes`,
          { limit: "extractedBytes", maximum: policy.maxExtractedBytes },
        );
      }

      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      const readStream = await zipFile.openReadStreamPromise(entry);
      const actualBytes = await writeEntry(
        readStream,
        destination,
        policy.maxFileBytes,
        policy.maxExtractedBytes,
        policy.maxExtractedBytes - totalBytes,
        onBytesWritten,
      );
      totalBytes += actualBytes;
      fileCount += 1;
    }

    manifest.assertHasRootIndex();
  } catch (error: unknown) {
    await rm(contentDirectory, { recursive: true, force: true });
    if (error instanceof ArtifactPolicyError) {
      throw new ZipValidationError(error.failure, error.message, error.details);
    }
    if (error instanceof ZipValidationError) {
      throw error;
    }
    if (isFilesystemError(error)) {
      throw error;
    }
    throw new ZipValidationError(
      "invalid",
      error instanceof Error ? error.message : "Invalid ZIP archive",
    );
  } finally {
    zipFile.close();
  }

  return { fileCount, totalBytes };
}

function isFilesystemError(error: unknown): error is NodeJS.ErrnoException {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    /^E[A-Z]+$/u.test(error.code)
  );
}
