import { lstat } from "node:fs/promises";

import {
  ArtifactEntryManifest,
  ArtifactPolicyError,
  validateZipEntryMetadata,
} from "@static-html-publishing/artifact-policy";
import { openPromise } from "yauzl";

import { CliError } from "../cli-error.js";
import { artifactInputError, throwIfAborted } from "./artifact-errors.js";
import {
  fileIdentitiesMatch,
  snapshotFileIdentity,
  type FileIdentity,
} from "./verified-file.js";

export type ZipSourceIdentity = FileIdentity;

export type ZipPreflightHooks = {
  afterEntry?(entryCount: number): Promise<void> | void;
  afterMetadataRead?(): Promise<void> | void;
};

export type ZipPreflightOptions = {
  hooks?: ZipPreflightHooks;
  openArchive?: typeof openPromise;
};

export async function preflightZip(
  archivePath: string,
  signal: AbortSignal,
  options: ZipPreflightOptions = {},
): Promise<ZipSourceIdentity> {
  const initialIdentity = await readRegularFileIdentity(archivePath);
  throwIfAborted(signal);

  let zipFile;
  try {
    const openArchive = options.openArchive ?? openPromise;
    zipFile = await openArchive(archivePath, {
      autoClose: false,
      strictFileNames: true,
      validateEntrySizes: true,
    });
  } catch (error: unknown) {
    throw artifactInputError(
      "INVALID_ZIP",
      "The artifact is not a valid ZIP archive.",
      archivePath,
      error,
    );
  }

  const manifest = new ArtifactEntryManifest();
  let entryCount = 0;
  try {
    for await (const entry of zipFile.eachEntry()) {
      throwIfAborted(signal);
      const kind = validateZipEntryMetadata(entry);
      manifest.register(entry.fileName, kind);
      entryCount += 1;
      await options.hooks?.afterEntry?.(entryCount);
      throwIfAborted(signal);
    }
    if (!manifest.hasRootIndex()) {
      throw artifactInputError(
        "ROOT_INDEX_REQUIRED",
        "index.html was not found at the artifact root.",
        archivePath,
      );
    }
  } catch (error: unknown) {
    if (error instanceof CliError) {
      throw error;
    }
    if (error instanceof ArtifactPolicyError) {
      throw artifactInputError(
        "INVALID_ARTIFACT_STRUCTURE",
        error.message,
        archivePath,
        error,
      );
    }
    if (signal.aborted) {
      throwIfAborted(signal);
    }
    throw artifactInputError(
      "INVALID_ZIP",
      "The ZIP archive metadata could not be read.",
      archivePath,
      error,
    );
  } finally {
    zipFile.close();
  }

  await options.hooks?.afterMetadataRead?.();
  throwIfAborted(signal);
  let finalIdentity: ZipSourceIdentity;
  try {
    finalIdentity = await readRegularFileIdentity(archivePath);
  } catch (error: unknown) {
    throw artifactInputError(
      "SOURCE_CHANGED",
      "The artifact changed while it was being prepared.",
      archivePath,
      error,
    );
  }
  if (!fileIdentitiesMatch(initialIdentity, finalIdentity)) {
    throw artifactInputError(
      "SOURCE_CHANGED",
      "The artifact changed while it was being prepared.",
      archivePath,
    );
  }
  return finalIdentity;
}

async function readRegularFileIdentity(
  filePath: string,
): Promise<ZipSourceIdentity> {
  let stats;
  try {
    stats = await lstat(filePath, { bigint: true });
  } catch (error: unknown) {
    throw artifactInputError(
      "INPUT_NOT_READABLE",
      "The artifact path could not be read.",
      filePath,
      error,
    );
  }
  if (!stats.isFile()) {
    throw artifactInputError(
      "REGULAR_FILE_REQUIRED",
      "The artifact must be a regular file.",
      filePath,
    );
  }
  return {
    ...snapshotFileIdentity(stats),
  };
}
