import path from "node:path";
import { isIP } from "node:net";

import {
  MAX_SITE_RETENTION_DAYS,
  MIN_SITE_RETENTION_DAYS,
  retentionPolicySchema,
  type RetentionPolicy,
} from "@static-html-publishing/contracts";
import { z } from "zod";

import { DEFAULT_UPLOAD_POLICY } from "./storage/upload-policy.js";

export const DEFAULT_RETENTION_SWEEP_INTERVAL_SECONDS = 60;
const FOREVER_RETENTION_DAYS_SENTINEL = -1;
export const CONFIG_VALIDATION_ISSUE_IDS = {
  PUBLIC_HOST_CONFLICT: "public_host_conflict",
  METRICS_HOST_INVALID: "metrics_host_invalid",
} as const;

export type ConfigValidationIssueId =
  (typeof CONFIG_VALIDATION_ISSUE_IDS)[keyof typeof CONFIG_VALIDATION_ISSUE_IDS];

export type ConfigValidationIssueParams = {
  configValidationIssueId: ConfigValidationIssueId;
};

const positiveInteger = (
  defaultValue: number,
  maximum = Number.MAX_SAFE_INTEGER,
  minimum = 1,
) =>
  z.preprocess(
    (value) => value ?? defaultValue,
    z.coerce.number().int().min(minimum).max(maximum),
  );

const defaultSiteRetentionPolicy = z
  .preprocess(
    (value) => value ?? FOREVER_RETENTION_DAYS_SENTINEL,
    z.coerce
      .number()
      .int()
      .refine(
        (value) =>
          value === FOREVER_RETENTION_DAYS_SENTINEL ||
          (value >= MIN_SITE_RETENTION_DAYS &&
            value <= MAX_SITE_RETENTION_DAYS),
        {
          message: `Must be ${FOREVER_RETENTION_DAYS_SENTINEL} or between ${MIN_SITE_RETENTION_DAYS} and ${MAX_SITE_RETENTION_DAYS}`,
        },
      ),
  )
  .transform((days): RetentionPolicy =>
    days === FOREVER_RETENTION_DAYS_SENTINEL
      ? { mode: "forever" }
      : { mode: "finite", days },
  )
  .pipe(retentionPolicySchema);

const originRootPattern = /^https?:\/\/[^/?#@]+\/?$/iu;
const whitespacePattern = /\s/u;
const strictBoolean = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

const hostnameLabelPattern = /^(?!-)[a-z\d-]{1,63}(?<!-)$/iu;
const listenerHost = z
  .string()
  .default("127.0.0.1")
  .superRefine((value, context) => {
    const isHostname =
      value.length <= 253 &&
      value.length > 0 &&
      !whitespacePattern.test(value) &&
      value.split(".").every((label) => hostnameLabelPattern.test(label));
    if (isIP(value) === 0 && !isHostname) {
      context.addIssue({
        code: "custom",
        message:
          "Host must be an IPv4 address, IPv6 address, or RFC 1123 hostname",
        params: configValidationIssueParams(
          CONFIG_VALIDATION_ISSUE_IDS.METRICS_HOST_INVALID,
        ),
      });
    }
  });

const originRootUrl = (defaultValue: string) =>
  z
    .string()
    .superRefine((value, context) => {
      if (whitespacePattern.test(value)) {
        context.addIssue({
          code: "custom",
          message: "URL must not contain whitespace",
        });
      }
    })
    .pipe(z.url())
    .default(defaultValue)
    .superRefine((value, context) => {
      const url = URL.parse(value);
      if (url === null) {
        return;
      }
      if (!originRootPattern.test(value)) {
        context.addIssue({
          code: "custom",
          message:
            "URL must contain only an origin and an optional trailing slash",
        });
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        context.addIssue({
          code: "custom",
          message: "URL must use the http or https protocol",
        });
      }
      if (url.username !== "" || url.password !== "") {
        context.addIssue({
          code: "custom",
          message: "URL must not contain credentials",
        });
      }
      if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
        context.addIssue({
          code: "custom",
          message: "URL must be an origin without a path, query, or fragment",
        });
      }
    });

const environmentSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "production", "test"])
      .default("development"),
    MANAGEMENT_HOST: z.string().trim().min(1).default("localhost"),
    MANAGEMENT_PORT: positiveInteger(3_000, 65_535),
    MANAGEMENT_PUBLIC_URL: originRootUrl("http://localhost:3000"),
    ARTIFACT_HOST: z.string().trim().min(1).default("127.0.0.1"),
    ARTIFACT_PORT: positiveInteger(3_001, 65_535),
    ARTIFACT_PUBLIC_BASE_URL: originRootUrl("http://127.0.0.1:3001"),
    APP_DATA_DIR: z.string().trim().min(1).optional(),
    MAX_UPLOAD_BYTES: positiveInteger(DEFAULT_UPLOAD_POLICY.maxUploadBytes),
    MAX_EXTRACTED_BYTES: positiveInteger(
      DEFAULT_UPLOAD_POLICY.maxExtractedBytes,
    ),
    MAX_FILE_BYTES: positiveInteger(DEFAULT_UPLOAD_POLICY.maxFileBytes),
    MAX_ARCHIVE_ENTRIES: positiveInteger(
      DEFAULT_UPLOAD_POLICY.maxArchiveEntries,
    ),
    MAX_PATH_BYTES: positiveInteger(DEFAULT_UPLOAD_POLICY.maxPathBytes),
    MAX_PATH_DEPTH: positiveInteger(DEFAULT_UPLOAD_POLICY.maxPathDepth),
    DEFAULT_SITE_RETENTION_DAYS: defaultSiteRetentionPolicy,
    RETENTION_SWEEP_INTERVAL_SECONDS: positiveInteger(
      DEFAULT_RETENTION_SWEEP_INTERVAL_SECONDS,
      86_400,
    ),
    AUDIT_RETENTION_DAYS: positiveInteger(90, 3_650),
    METRICS_ENABLED: strictBoolean,
    METRICS_HOST: listenerHost,
    METRICS_PORT: positiveInteger(9_464, 65_535),
    WEB_DEV_SERVER_URL: originRootUrl("http://127.0.0.1:5173"),
  })
  .superRefine((environment, context) => {
    if (environment.MANAGEMENT_PORT === environment.ARTIFACT_PORT) {
      context.addIssue({
        code: "custom",
        message: "Management and artifact ports must be different",
        path: ["ARTIFACT_PORT"],
      });
    }
    if (
      environment.METRICS_ENABLED &&
      (environment.METRICS_PORT === environment.MANAGEMENT_PORT ||
        environment.METRICS_PORT === environment.ARTIFACT_PORT)
    ) {
      context.addIssue({
        code: "custom",
        message: "Metrics port must differ from management and artifact ports",
        path: ["METRICS_PORT"],
      });
    }

    const managementUrl = URL.parse(environment.MANAGEMENT_PUBLIC_URL);
    const artifactUrl = URL.parse(environment.ARTIFACT_PUBLIC_BASE_URL);
    if (
      managementUrl !== null &&
      artifactUrl !== null &&
      managementUrl.origin === artifactUrl.origin
    ) {
      context.addIssue({
        code: "custom",
        message: "Management and artifact public origins must be different",
        path: ["ARTIFACT_PUBLIC_BASE_URL"],
        params: configValidationIssueParams(
          CONFIG_VALIDATION_ISSUE_IDS.PUBLIC_HOST_CONFLICT,
        ),
      });
    }
    if (
      managementUrl !== null &&
      artifactUrl !== null &&
      canonicalPublicHostname(managementUrl.hostname) ===
        canonicalPublicHostname(artifactUrl.hostname)
    ) {
      context.addIssue({
        code: "custom",
        message: "Management and artifact public hosts must be different",
        path: ["ARTIFACT_PUBLIC_BASE_URL"],
        params: configValidationIssueParams(
          CONFIG_VALIDATION_ISSUE_IDS.PUBLIC_HOST_CONFLICT,
        ),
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
  defaultSiteRetentionPolicy: RetentionPolicy;
  retentionSweepIntervalSeconds: number;
  auditRetentionDays: number;
  metricsEnabled: boolean;
  metricsHost: string;
  metricsPort: number;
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
    dataDirectory: path.resolve(
      workspaceDirectory,
      parsed.APP_DATA_DIR ?? "data",
    ),
    maxUploadBytes: parsed.MAX_UPLOAD_BYTES,
    maxExtractedBytes: parsed.MAX_EXTRACTED_BYTES,
    maxFileBytes: parsed.MAX_FILE_BYTES,
    maxArchiveEntries: parsed.MAX_ARCHIVE_ENTRIES,
    maxPathBytes: parsed.MAX_PATH_BYTES,
    maxPathDepth: parsed.MAX_PATH_DEPTH,
    defaultSiteRetentionPolicy: parsed.DEFAULT_SITE_RETENTION_DAYS,
    retentionSweepIntervalSeconds: parsed.RETENTION_SWEEP_INTERVAL_SECONDS,
    auditRetentionDays: parsed.AUDIT_RETENTION_DAYS,
    metricsEnabled: parsed.METRICS_ENABLED,
    metricsHost: parsed.METRICS_HOST,
    metricsPort: parsed.METRICS_PORT,
    webDevelopmentServerUrl: stripTrailingSlash(parsed.WEB_DEV_SERVER_URL),
  };
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/$/u, "");
}

function canonicalPublicHostname(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname;
  }
  if (isIP(hostname) !== 0) {
    return hostname;
  }
  return hostname.toLowerCase().replace(/\.+$/u, "");
}

function configValidationIssueParams(
  configValidationIssueId: ConfigValidationIssueId,
): ConfigValidationIssueParams {
  return { configValidationIssueId };
}
