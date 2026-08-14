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
  it("uses the immutable content-type registry keys as the complete allowlist", () => {
    const allowedExtensions = Object.keys(PUBLISHED_CONTENT_TYPES);

    expect(Object.isFrozen(PUBLISHED_CONTENT_TYPES)).toBe(true);
    expect(allowedExtensions.every((extension) => isAllowedFilePath(`artifact${extension}`))).toBe(true);
    expect(allowedExtensions.every((extension) => contentTypeForPath(`artifact${extension}`) !== null)).toBe(true);
  });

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
