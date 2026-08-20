import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { seedRetentionTemplate } from "./retention-template.ts";

const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));
const dataDirectory = process.env.PERF_DATA_DIR;
const fixedNow = process.env.PERF_FIXED_NOW;
const siteCount = Number(process.env.PERF_SITE_COUNT);
if (
  dataDirectory === undefined ||
  fixedNow === undefined ||
  ![100, 1_000, 10_000].includes(siteCount) ||
  process.send === undefined
) {
  throw new Error("Retention template child configuration is invalid");
}

const [{ createApplication }, { defaultApplicationPaths }] = await Promise.all([
  import(
    pathToFileURL(path.join(workspaceRoot, "apps/server/dist/app.js")).href
  ),
  import(
    pathToFileURL(path.join(workspaceRoot, "apps/server/dist/main.js")).href
  ),
]);
const clock = { now: () => new Date(fixedNow) };
const application = await createApplication(
  {
    nodeEnvironment: "production",
    managementHost: "127.0.0.1",
    managementPort: 41_001,
    managementPublicUrl: "http://localhost:41001",
    artifactHost: "127.0.0.1",
    artifactPort: 41_002,
    artifactPublicBaseUrl: "http://127.0.0.1:41002",
    dataDirectory,
    maxUploadBytes: 128 * 1_048_576,
    maxExtractedBytes: 256 * 1_048_576,
    maxFileBytes: 128 * 1_048_576,
    maxArchiveEntries: 20_000,
    maxPathBytes: 1_024,
    maxPathDepth: 32,
    defaultSiteRetentionDays: 14,
    retentionSweepIntervalSeconds: 86_400,
    auditRetentionDays: 90,
    metricsEnabled: false,
    metricsPort: 41_003,
    webDevelopmentServerUrl: "http://127.0.0.1:5173",
  },
  defaultApplicationPaths(),
  { clock },
);
try {
  await seedRetentionTemplate({
    database: application.database,
    dataDirectory,
    siteCount: siteCount as 100 | 1_000 | 10_000,
    now: clock.now(),
  });
} finally {
  await application.close();
}
process.send({ type: "templateReady", siteCount }, () => process.exit(0));
