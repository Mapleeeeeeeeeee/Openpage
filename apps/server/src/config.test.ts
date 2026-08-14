import path from "node:path";

import { describe, expect, it } from "vitest";
import { ZodError } from "zod";

import { loadConfig } from "./config.js";
import { DEFAULT_UPLOAD_POLICY } from "./storage/upload-policy.js";

describe("loadConfig", () => {
  it("provides safe local defaults and resolves the data directory", () => {
    const workspaceDirectory = path.resolve("fixture-workspace");

    const config = loadConfig({}, workspaceDirectory);

    expect(config).toMatchObject({
      managementHost: "localhost",
      managementPort: 3_000,
      managementPublicUrl: "http://localhost:3000",
      artifactHost: "127.0.0.1",
      artifactPort: 3_001,
      artifactPublicBaseUrl: "http://127.0.0.1:3001",
      dataDirectory: path.join(workspaceDirectory, "data"),
      maxUploadBytes: DEFAULT_UPLOAD_POLICY.maxUploadBytes,
      maxExtractedBytes: DEFAULT_UPLOAD_POLICY.maxExtractedBytes,
      maxFileBytes: DEFAULT_UPLOAD_POLICY.maxFileBytes,
      maxArchiveEntries: DEFAULT_UPLOAD_POLICY.maxArchiveEntries,
      maxPathBytes: DEFAULT_UPLOAD_POLICY.maxPathBytes,
      maxPathDepth: DEFAULT_UPLOAD_POLICY.maxPathDepth,
    });
  });

  it.each([
    [{ MANAGEMENT_PORT: "3001", ARTIFACT_PORT: "3001" }, "ARTIFACT_PORT", "custom"],
    [
      {
        MANAGEMENT_PUBLIC_URL: "http://localhost:3000",
        ARTIFACT_PUBLIC_BASE_URL: "http://localhost:3001",
      },
      "ARTIFACT_PUBLIC_BASE_URL",
      "custom",
    ],
    [{ MAX_UPLOAD_BYTES: "0" }, "MAX_UPLOAD_BYTES", "too_small"],
    [{ MANAGEMENT_PORT: "70000" }, "MANAGEMENT_PORT", "too_big"],
  ])("rejects unsafe configuration: %s", (environment, expectedPath, expectedCode) => {
    try {
      loadConfig(environment);
      expect.fail("Expected configuration validation to fail");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ZodError);
      const validationError = error as ZodError;
      expect(validationError.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: expectedCode, path: [expectedPath] }),
        ]),
      );
    }
  });

  it("parses numeric limits and an absolute custom data directory", () => {
    const dataDirectory = path.resolve("custom-data");

    const config = loadConfig({
      APP_DATA_DIR: dataDirectory,
      MAX_ARCHIVE_ENTRIES: "42",
      MAX_PATH_DEPTH: "7",
    });

    expect(config.dataDirectory).toBe(dataDirectory);
    expect(config.maxArchiveEntries).toBe(42);
    expect(config.maxPathDepth).toBe(7);
  });
});
