import {
  ArtifactPolicyError,
  PUBLISHED_CONTENT_TYPES,
  contentTypeForPath,
  isAllowedFilePath,
  validateArtifactEntryPath,
} from "@static-html-publishing/artifact-policy";

export type UploadPolicy = {
  maxUploadBytes: number;
  maxExtractedBytes: number;
  maxFileBytes: number;
  maxArchiveEntries: number;
  maxPathBytes: number;
  maxPathDepth: number;
};

export const DEFAULT_UPLOAD_POLICY: UploadPolicy = {
  maxUploadBytes: 26_214_400,
  maxExtractedBytes: 104_857_600,
  maxFileBytes: 26_214_400,
  maxArchiveEntries: 1_000,
  maxPathBytes: 240,
  maxPathDepth: 20,
};

export type ValidatedArchivePath = {
  relativePath: string;
  segments: string[];
};

export type PathValidationFailure = "invalid" | "limit";

export { ArtifactPolicyError as PathValidationError };

export function validateUploadPolicy(policy: UploadPolicy): void {
  for (const [name, value] of Object.entries(policy)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`${name} must be a positive safe integer`);
    }
  }
}

export function validateArchivePath(
  rawPath: string,
  isDirectory: boolean,
  policy: UploadPolicy,
): ValidatedArchivePath {
  return validateArtifactEntryPath(
    rawPath,
    isDirectory ? "directory" : "file",
    policy,
  );
}

export { PUBLISHED_CONTENT_TYPES, contentTypeForPath, isAllowedFilePath };
