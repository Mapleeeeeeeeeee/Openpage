import path from "node:path";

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

export type ValidatedArchivePath = {
  relativePath: string;
  segments: string[];
};

export type PathValidationFailure = "invalid" | "limit";

export class PathValidationError extends Error {
  constructor(
    readonly failure: PathValidationFailure,
    message: string,
    readonly details?: Record<string, string | number>,
  ) {
    super(message);
    this.name = "PathValidationError";
  }
}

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
  if (rawPath.length === 0 || rawPath.includes("\\") || rawPath.includes("\0")) {
    throw new PathValidationError("invalid", "Archive entry has an invalid path");
  }

  if (path.posix.isAbsolute(rawPath) || /^[a-zA-Z]:\//u.test(rawPath)) {
    throw new PathValidationError("invalid", "Archive entry path must be relative");
  }

  const pathWithoutDirectoryMarker = isDirectory && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  if (pathWithoutDirectoryMarker.length === 0) {
    throw new PathValidationError("invalid", "Archive root directory entry is not allowed");
  }

  if (!isDirectory && rawPath.endsWith("/")) {
    throw new PathValidationError("invalid", "Regular file path cannot end with a slash");
  }

  const rawSegments = pathWithoutDirectoryMarker.split("/");
  if (rawSegments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new PathValidationError("invalid", "Archive entry contains an unsafe path segment");
  }

  if (rawSegments.length > policy.maxPathDepth) {
    throw new PathValidationError(
      "limit",
      `Archive entry exceeds the maximum path depth of ${policy.maxPathDepth}`,
      { limit: "pathDepth", maximum: policy.maxPathDepth },
    );
  }

  const segments = rawSegments.map((segment) => segment.normalize("NFC"));
  const relativePath = segments.join("/");
  if (Buffer.byteLength(relativePath, "utf8") > policy.maxPathBytes) {
    throw new PathValidationError(
      "limit",
      `Archive entry path exceeds the maximum of ${policy.maxPathBytes} bytes`,
      { limit: "pathBytes", maximum: policy.maxPathBytes },
    );
  }

  if (segments.some((segment) => segment.startsWith(".")) || segments.includes("__MACOSX")) {
    throw new PathValidationError("invalid", "Dotfiles and macOS metadata are not allowed");
  }

  return { relativePath, segments };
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
  return PUBLISHED_CONTENT_TYPES[extension as keyof typeof PUBLISHED_CONTENT_TYPES];
}
