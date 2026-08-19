import path from "node:path";

export const PUBLISHED_CONTENT_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
} as const);

export type ArtifactPathLimits = {
  maxPathBytes: number;
  maxPathDepth: number;
};

export type ValidatedArtifactPath = {
  relativePath: string;
  segments: string[];
};

export type ArtifactEntryKind = "directory" | "file";
export type ArtifactZipEntryMetadata = {
  fileName: string;
  externalFileAttributes: number;
  generalPurposeBitFlag: number;
  compressionMethod: number;
};
export type ArtifactPolicyFailure = "invalid" | "limit";

const ENCRYPTED_FLAG = 0x1;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_DIRECTORY_TYPE = 0o040000;
const UNIX_REGULAR_FILE_TYPE = 0o100000;
const STORED_COMPRESSION = 0;
const DEFLATE_COMPRESSION = 8;

export class ArtifactPolicyError extends Error {
  constructor(
    readonly failure: ArtifactPolicyFailure,
    message: string,
    readonly details?: Record<string, string | number>,
  ) {
    super(message);
    this.name = "ArtifactPolicyError";
  }
}

export function validateArtifactEntryPath(
  rawPath: string,
  kind: ArtifactEntryKind,
  limits?: ArtifactPathLimits,
): ValidatedArtifactPath {
  const isDirectory = kind === "directory";
  if (
    rawPath.length === 0 ||
    rawPath.includes("\\") ||
    rawPath.includes("\0")
  ) {
    throw new ArtifactPolicyError(
      "invalid",
      "Archive entry has an invalid path",
    );
  }

  if (path.posix.isAbsolute(rawPath) || /^[a-zA-Z]:\//u.test(rawPath)) {
    throw new ArtifactPolicyError(
      "invalid",
      "Archive entry path must be relative",
    );
  }

  const pathWithoutDirectoryMarker =
    isDirectory && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  if (pathWithoutDirectoryMarker.length === 0) {
    throw new ArtifactPolicyError(
      "invalid",
      "Archive root directory entry is not allowed",
    );
  }

  if (!isDirectory && rawPath.endsWith("/")) {
    throw new ArtifactPolicyError(
      "invalid",
      "Regular file path cannot end with a slash",
    );
  }

  const rawSegments = pathWithoutDirectoryMarker.split("/");
  if (
    rawSegments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    throw new ArtifactPolicyError(
      "invalid",
      "Archive entry contains an unsafe path segment",
    );
  }

  if (limits !== undefined && rawSegments.length > limits.maxPathDepth) {
    throw new ArtifactPolicyError(
      "limit",
      `Archive entry exceeds the maximum path depth of ${limits.maxPathDepth}`,
      { limit: "pathDepth", maximum: limits.maxPathDepth },
    );
  }

  const segments = rawSegments.map((segment) => segment.normalize("NFC"));
  const relativePath = segments.join("/");
  if (
    limits !== undefined &&
    Buffer.byteLength(relativePath, "utf8") > limits.maxPathBytes
  ) {
    throw new ArtifactPolicyError(
      "limit",
      `Archive entry path exceeds the maximum of ${limits.maxPathBytes} bytes`,
      { limit: "pathBytes", maximum: limits.maxPathBytes },
    );
  }

  if (
    segments.some((segment) => segment.startsWith(".")) ||
    segments.includes("__MACOSX")
  ) {
    throw new ArtifactPolicyError(
      "invalid",
      "Dotfiles and macOS metadata are not allowed",
    );
  }

  return { relativePath, segments };
}

export function validateZipEntryMetadata(
  entry: ArtifactZipEntryMetadata,
): ArtifactEntryKind {
  if ((entry.generalPurposeBitFlag & ENCRYPTED_FLAG) !== 0) {
    throw new ArtifactPolicyError(
      "invalid",
      "Encrypted archive entries are not supported",
    );
  }
  if (
    entry.compressionMethod !== STORED_COMPRESSION &&
    entry.compressionMethod !== DEFLATE_COMPRESSION
  ) {
    throw new ArtifactPolicyError(
      "invalid",
      "Archive entry uses an unsupported compression method",
    );
  }

  const hasDirectoryMarker = entry.fileName.endsWith("/");
  const unixMode = entry.externalFileAttributes >>> 16;
  const unixFileType = unixMode & UNIX_FILE_TYPE_MASK;
  if (unixFileType === 0) {
    return hasDirectoryMarker ? "directory" : "file";
  }
  if (unixFileType === UNIX_DIRECTORY_TYPE && hasDirectoryMarker) {
    return "directory";
  }
  if (unixFileType === UNIX_REGULAR_FILE_TYPE && !hasDirectoryMarker) {
    return "file";
  }
  throw new ArtifactPolicyError(
    "invalid",
    "Archive contains a symlink or non-regular entry",
  );
}

export function isAllowedFilePath(relativePath: string): boolean {
  const filename = path.posix.basename(relativePath);
  return !filename.startsWith(".") && contentTypeForPath(filename) !== null;
}

export function contentTypeForPath(relativePath: string): string | null {
  const extension = path.posix.extname(relativePath).toLowerCase();
  if (!Object.hasOwn(PUBLISHED_CONTENT_TYPES, extension)) {
    return null;
  }
  return PUBLISHED_CONTENT_TYPES[
    extension as keyof typeof PUBLISHED_CONTENT_TYPES
  ];
}

export class ArtifactEntryManifest {
  readonly #limits: ArtifactPathLimits | undefined;
  readonly #entriesByKey = new Map<
    string,
    { kind: ArtifactEntryKind; relativePath: string }
  >();
  readonly #canonicalPaths = new Map<string, string>();
  readonly #ancestorKeys = new Set<string>();
  #hasRootIndex = false;

  constructor(limits?: ArtifactPathLimits) {
    this.#limits = limits;
  }

  register(rawPath: string, kind: ArtifactEntryKind): ValidatedArtifactPath {
    const validatedPath = validateArtifactEntryPath(
      rawPath,
      kind,
      this.#limits,
    );
    const entryKey = canonicalKey(validatedPath.relativePath);
    if (kind === "file" && !isAllowedFilePath(validatedPath.relativePath)) {
      throw new ArtifactPolicyError(
        "invalid",
        `File type is not allowed: ${validatedPath.relativePath}`,
      );
    }
    if (this.#entriesByKey.has(entryKey)) {
      throw new ArtifactPolicyError(
        "invalid",
        "Archive contains duplicate or colliding paths",
      );
    }

    const prefixes = pathPrefixes(validatedPath.segments);
    for (const candidatePath of [...prefixes, validatedPath.relativePath]) {
      const candidateKey = canonicalKey(candidatePath);
      const existingPath = this.#canonicalPaths.get(candidateKey);
      if (existingPath !== undefined && existingPath !== candidatePath) {
        throw new ArtifactPolicyError(
          "invalid",
          "Archive contains paths that collide on a case-insensitive filesystem",
        );
      }
    }

    for (const prefix of prefixes) {
      const existingPrefix = this.#entriesByKey.get(canonicalKey(prefix));
      if (existingPrefix?.kind === "file") {
        throw new ArtifactPolicyError(
          "invalid",
          "Archive file conflicts with a child path",
        );
      }
    }

    if (kind === "file") {
      if (this.#ancestorKeys.has(entryKey)) {
        throw new ArtifactPolicyError(
          "invalid",
          "Archive file conflicts with an existing directory path",
        );
      }
      this.#hasRootIndex ||= validatedPath.relativePath === "index.html";
    }

    for (const candidatePath of [...prefixes, validatedPath.relativePath]) {
      this.#canonicalPaths.set(canonicalKey(candidatePath), candidatePath);
    }
    this.#entriesByKey.set(entryKey, {
      kind,
      relativePath: validatedPath.relativePath,
    });
    for (const prefix of prefixes) {
      this.#ancestorKeys.add(canonicalKey(prefix));
    }
    return validatedPath;
  }

  assertHasRootIndex(): void {
    if (!this.hasRootIndex()) {
      throw new ArtifactPolicyError(
        "invalid",
        "ZIP archive must contain index.html at its root",
      );
    }
  }

  hasRootIndex(): boolean {
    return this.#hasRootIndex;
  }
}

function canonicalKey(relativePath: string): string {
  return relativePath.normalize("NFC").toLowerCase();
}

function pathPrefixes(segments: readonly string[]): string[] {
  return segments
    .slice(0, -1)
    .map((_, index) => segments.slice(0, index + 1).join("/"));
}
