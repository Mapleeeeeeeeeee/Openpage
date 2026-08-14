import { createWriteStream } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type Entry, openPromise } from "yauzl";

import {
  isAllowedFilePath,
  PathValidationError,
  type UploadPolicy,
  validateArchivePath,
} from "./upload-policy.js";

const ENCRYPTED_FLAG = 0x1;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_DIRECTORY_TYPE = 0o040000;
const UNIX_REGULAR_FILE_TYPE = 0o100000;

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

function classifyEntry(entry: Entry): "directory" | "file" {
  const hasDirectoryMarker = entry.fileName.endsWith("/");
  const unixMode = entry.externalFileAttributes >>> 16;
  const unixFileType = unixMode & UNIX_FILE_TYPE_MASK;

  if (unixFileType !== 0) {
    if (unixFileType === UNIX_DIRECTORY_TYPE && hasDirectoryMarker) {
      return "directory";
    }
    if (unixFileType === UNIX_REGULAR_FILE_TYPE && !hasDirectoryMarker) {
      return "file";
    }
    throw new ZipValidationError("invalid", "Archive contains a symlink or non-regular entry");
  }

  return hasDirectoryMarker ? "directory" : "file";
}

function validateEntryData(entry: Entry): void {
  if ((entry.generalPurposeBitFlag & ENCRYPTED_FLAG) !== 0 || entry.isEncrypted()) {
    throw new ZipValidationError("invalid", "Encrypted archive entries are not supported");
  }
  if (!entry.canDecodeFileData()) {
    throw new ZipValidationError("invalid", "Archive entry uses an unsupported compression method");
  }
}

function registerUniquePath(relativePath: string, seenPaths: Set<string>): void {
  const caseInsensitiveKey = relativePath.toLowerCase();
  if (seenPaths.has(caseInsensitiveKey)) {
    throw new ZipValidationError("invalid", "Archive contains duplicate or colliding paths");
  }
  seenPaths.add(caseInsensitiveKey);
}

function registerCanonicalPath(relativePath: string, canonicalPaths: Map<string, string>): void {
  const key = relativePath.toLowerCase();
  const existingPath = canonicalPaths.get(key);
  if (existingPath !== undefined && existingPath !== relativePath) {
    throw new ZipValidationError("invalid", "Archive contains paths that collide on a case-insensitive filesystem");
  }
  canonicalPaths.set(key, relativePath);
}

function pathPrefixes(segments: string[]): string[] {
  return segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("/"));
}

async function writeEntry(
  source: NodeJS.ReadableStream,
  destination: string,
  maxFileBytes: number,
  maxExtractedBytes: number,
  remainingTotalBytes: number,
): Promise<number> {
  let writtenBytes = 0;
  const byteCounter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      writtenBytes += chunk.length;
      if (writtenBytes > maxFileBytes) {
        callback(new ZipValidationError(
          "limit",
          `Archive file exceeds the single-file size limit of ${maxFileBytes} bytes`,
          { limit: "singleFileBytes", maximum: maxFileBytes },
        ));
        return;
      }
      if (writtenBytes > remainingTotalBytes) {
        callback(new ZipValidationError(
          "limit",
          `Archive exceeds the total extracted size limit of ${maxExtractedBytes} bytes`,
          { limit: "extractedBytes", maximum: maxExtractedBytes },
        ));
        return;
      }
      callback(null, chunk);
    },
  });

  await pipeline(source, byteCounter, createWriteStream(destination, { flags: "wx", mode: 0o600 }));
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
): Promise<ExtractedArtifact> {
  let zipFile;
  try {
    zipFile = await openPromise(archivePath, {
      strictFileNames: true,
      validateEntrySizes: true,
    });
  } catch (error: unknown) {
    throw new ZipValidationError("invalid", error instanceof Error ? error.message : "Invalid ZIP archive");
  }

  let entryCount = 0;
  let fileCount = 0;
  let totalBytes = 0;
  let hasRootIndex = false;
  const seenEntryPaths = new Set<string>();
  const regularFilePaths = new Set<string>();
  const canonicalPaths = new Map<string, string>();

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

      validateEntryData(entry);
      const entryKind = classifyEntry(entry);
      let validatedPath;
      try {
        validatedPath = validateArchivePath(entry.fileName, entryKind === "directory", policy);
      } catch (error: unknown) {
        if (error instanceof PathValidationError) {
          throw new ZipValidationError(error.failure, error.message, error.details);
        }
        throw error;
      }

      registerUniquePath(validatedPath.relativePath, seenEntryPaths);
      const prefixes = pathPrefixes(validatedPath.segments);
      for (const prefix of prefixes) {
        registerCanonicalPath(prefix, canonicalPaths);
      }
      registerCanonicalPath(validatedPath.relativePath, canonicalPaths);
      if (prefixes.some((prefix) => regularFilePaths.has(prefix.toLowerCase()))) {
        throw new ZipValidationError("invalid", "Archive file conflicts with a child path");
      }

      const destination = path.join(contentDirectory, ...validatedPath.segments);
      if (entryKind === "directory") {
        await mkdir(destination, { recursive: true, mode: 0o700 });
        continue;
      }

      if (!isAllowedFilePath(validatedPath.relativePath)) {
        throw new ZipValidationError("invalid", `File type is not allowed: ${validatedPath.relativePath}`);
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

      const ownKey = validatedPath.relativePath.toLowerCase();
      const hasExistingChildren = [...seenEntryPaths].some((seenPath) => seenPath.startsWith(`${ownKey}/`));
      if (hasExistingChildren) {
        throw new ZipValidationError("invalid", "Archive file conflicts with an existing directory path");
      }
      regularFilePaths.add(ownKey);

      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      const readStream = await zipFile.openReadStreamPromise(entry);
      const actualBytes = await writeEntry(
        readStream,
        destination,
        policy.maxFileBytes,
        policy.maxExtractedBytes,
        policy.maxExtractedBytes - totalBytes,
      );
      totalBytes += actualBytes;
      fileCount += 1;
      hasRootIndex ||= validatedPath.relativePath === "index.html";
    }
  } catch (error: unknown) {
    await rm(contentDirectory, { recursive: true, force: true });
    if (error instanceof ZipValidationError) {
      throw error;
    }
    if (isFilesystemError(error)) {
      throw error;
    }
    throw new ZipValidationError("invalid", error instanceof Error ? error.message : "Invalid ZIP archive");
  } finally {
    zipFile.close();
  }

  if (!hasRootIndex) {
    await rm(contentDirectory, { recursive: true, force: true });
    throw new ZipValidationError("invalid", "ZIP archive must contain index.html at its root");
  }

  return { fileCount, totalBytes };
}

function isFilesystemError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && typeof error.code === "string" && /^E[A-Z]+$/u.test(error.code);
}
