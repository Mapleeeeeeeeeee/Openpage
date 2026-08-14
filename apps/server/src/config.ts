import path from "node:path";

import { z } from "zod";

const positiveInteger = (defaultValue: number, maximum = Number.MAX_SAFE_INTEGER) =>
  z.preprocess(
    (value) => value ?? defaultValue,
    z.coerce.number().int().positive().max(maximum),
  );

const environmentSchema = z
  .object({
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    MANAGEMENT_HOST: z.string().trim().min(1).default("localhost"),
    MANAGEMENT_PORT: positiveInteger(3_000, 65_535),
    MANAGEMENT_PUBLIC_URL: z.url().default("http://localhost:3000"),
    ARTIFACT_HOST: z.string().trim().min(1).default("127.0.0.1"),
    ARTIFACT_PORT: positiveInteger(3_001, 65_535),
    ARTIFACT_PUBLIC_BASE_URL: z.url().default("http://127.0.0.1:3001"),
    APP_DATA_DIR: z.string().trim().min(1).optional(),
    MAX_UPLOAD_BYTES: positiveInteger(26_214_400),
    MAX_EXTRACTED_BYTES: positiveInteger(104_857_600),
    MAX_FILE_BYTES: positiveInteger(26_214_400),
    MAX_ARCHIVE_ENTRIES: positiveInteger(1_000),
    MAX_PATH_BYTES: positiveInteger(240),
    MAX_PATH_DEPTH: positiveInteger(20),
    WEB_DEV_SERVER_URL: z.url().default("http://127.0.0.1:5173"),
  })
  .superRefine((environment, context) => {
    if (environment.MANAGEMENT_PORT === environment.ARTIFACT_PORT) {
      context.addIssue({
        code: "custom",
        message: "Management and artifact ports must be different",
        path: ["ARTIFACT_PORT"],
      });
    }

    const managementUrl = new URL(environment.MANAGEMENT_PUBLIC_URL);
    const artifactUrl = new URL(environment.ARTIFACT_PUBLIC_BASE_URL);
    if (managementUrl.origin === artifactUrl.origin) {
      context.addIssue({
        code: "custom",
        message: "Management and artifact public origins must be different",
        path: ["ARTIFACT_PUBLIC_BASE_URL"],
      });
    }
    if (managementUrl.hostname === artifactUrl.hostname) {
      context.addIssue({
        code: "custom",
        message: "Management and artifact public hosts must be different",
        path: ["ARTIFACT_PUBLIC_BASE_URL"],
      });
    }
  });

export type AppConfig = {
  nodeEnvironment: "development" | "production" | "test";
  managementHost: string;
  managementPort: number;
  managementPublicUrl: string;
  artifactHost: string;
  artifactPort: number;
  artifactPublicBaseUrl: string;
  dataDirectory: string;
  maxUploadBytes: number;
  maxExtractedBytes: number;
  maxFileBytes: number;
  maxArchiveEntries: number;
  maxPathBytes: number;
  maxPathDepth: number;
  webDevelopmentServerUrl: string;
};

export function loadConfig(
  environment: NodeJS.ProcessEnv = process.env,
  workspaceDirectory: string = process.cwd(),
): AppConfig {
  const parsed = environmentSchema.parse(environment);
  return {
    nodeEnvironment: parsed.NODE_ENV,
    managementHost: parsed.MANAGEMENT_HOST,
    managementPort: parsed.MANAGEMENT_PORT,
    managementPublicUrl: stripTrailingSlash(parsed.MANAGEMENT_PUBLIC_URL),
    artifactHost: parsed.ARTIFACT_HOST,
    artifactPort: parsed.ARTIFACT_PORT,
    artifactPublicBaseUrl: stripTrailingSlash(parsed.ARTIFACT_PUBLIC_BASE_URL),
    dataDirectory: path.resolve(workspaceDirectory, parsed.APP_DATA_DIR ?? "data"),
    maxUploadBytes: parsed.MAX_UPLOAD_BYTES,
    maxExtractedBytes: parsed.MAX_EXTRACTED_BYTES,
    maxFileBytes: parsed.MAX_FILE_BYTES,
    maxArchiveEntries: parsed.MAX_ARCHIVE_ENTRIES,
    maxPathBytes: parsed.MAX_PATH_BYTES,
    maxPathDepth: parsed.MAX_PATH_DEPTH,
    webDevelopmentServerUrl: stripTrailingSlash(parsed.WEB_DEV_SERVER_URL),
  };
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/$/u, "");
}
