import { describe, expect, it } from "vitest";

import {
  contentTypeForPath,
  DEFAULT_UPLOAD_POLICY,
  isAllowedFilePath,
  PathValidationError,
  PUBLISHED_CONTENT_TYPES,
  validateArchivePath,
  validateUploadPolicy,
} from "./upload-policy.js";

const ARCHITECTURE_CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json; charset=utf-8",
} as const;

describe("validateUploadPolicy", () => {
  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects unsafe numeric limit %s", (invalidLimit) => {
    expect(() => validateUploadPolicy({ ...DEFAULT_UPLOAD_POLICY, maxFileBytes: invalidLimit })).toThrow(TypeError);
  });
});

describe("validateArchivePath", () => {
  it.each([
    ["empty path", "", false],
    ["NUL", "bad\0name.txt", false],
    ["root directory marker", "/", true],
    ["file ending in slash", "index.html/", false],
  ])("rejects an invalid %s", (_label, archivePath, isDirectory) => {
    expect(() => validateArchivePath(archivePath, isDirectory, DEFAULT_UPLOAD_POLICY)).toThrow(PathValidationError);
  });

  it("normalizes Unicode paths to NFC before writing", () => {
    expect(validateArchivePath("cafe\u0301.txt", false, DEFAULT_UPLOAD_POLICY).relativePath).toBe("caf\u00e9.txt");
  });
});

describe("published file allowlist", () => {
  it("matches the architecture's complete immutable extension-to-MIME registry", () => {
    expect(Object.isFrozen(PUBLISHED_CONTENT_TYPES)).toBe(true);
    expect(PUBLISHED_CONTENT_TYPES).toEqual(ARCHITECTURE_CONTENT_TYPES);
  });

  it.each(Object.entries(ARCHITECTURE_CONTENT_TYPES))(
    "allows %s and serves it as %s",
    (extension, expectedContentType) => {
      expect(isAllowedFilePath(`artifact${extension}`)).toBe(true);
      expect(contentTypeForPath(`artifact${extension}`)).toBe(expectedContentType);
    },
  );

  it.each([
    ["index.HTML", true],
    ["asset.WOFF2", true],
    [".hidden.html", false],
    ["README", false],
    ["payload.exe", false],
  ])("classifies %s as allowed=%s", (filename, expectedAllowed) => {
    expect(isAllowedFilePath(filename)).toBe(expectedAllowed);
  });

  it.each([
    ["index.html", "text/html; charset=utf-8"],
    ["styles.css", "text/css; charset=utf-8"],
    ["photo.jpeg", "image/jpeg"],
    ["module.wasm", "application/wasm"],
    ["payload.exe", null],
  ])("maps %s to its allowlisted content type", (filename, expectedContentType) => {
    expect(contentTypeForPath(filename)).toBe(expectedContentType);
  });
});
