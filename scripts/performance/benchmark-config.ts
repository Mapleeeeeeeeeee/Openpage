import type { AppConfig } from "../../apps/server/src/config.ts";

export type BenchmarkConfigInput = {
  dataDirectory: string;
  managementPort: number;
  artifactPort: number;
  metricsPort: number;
  metricsEnabled: boolean;
  maxArchiveEntries?: number;
};

export function buildBenchmarkConfig(input: BenchmarkConfigInput): AppConfig {
  return {
    nodeEnvironment: "production",
    managementHost: "127.0.0.1",
    managementPort: input.managementPort,
    managementPublicUrl: `http://localhost:${input.managementPort}`,
    artifactHost: "127.0.0.1",
    artifactPort: input.artifactPort,
    artifactPublicBaseUrl: `http://127.0.0.1:${input.artifactPort}`,
    dataDirectory: input.dataDirectory,
    maxUploadBytes: 128 * 1_048_576,
    maxExtractedBytes: 256 * 1_048_576,
    maxFileBytes: 128 * 1_048_576,
    maxArchiveEntries: input.maxArchiveEntries ?? 2_000,
    maxPathBytes: 1_024,
    maxPathDepth: 32,
    defaultSiteRetentionPolicy: { mode: "finite", days: 14 },
    retentionSweepIntervalSeconds: 86_400,
    auditRetentionDays: 90,
    metricsEnabled: input.metricsEnabled,
    metricsHost: "127.0.0.1",
    metricsPort: input.metricsPort,
    webDevelopmentServerUrl: "http://127.0.0.1:5173",
  } satisfies AppConfig;
}
