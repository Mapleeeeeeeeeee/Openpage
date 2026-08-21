import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { Application } from "../../apps/server/dist/app.js";
import { buildBenchmarkConfig } from "./benchmark-config.ts";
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

const appModule = (await import(
  pathToFileURL(path.join(workspaceRoot, "apps/server/dist/app.js")).href
)) as typeof import("../../apps/server/dist/app.js");
const mainModule = (await import(
  pathToFileURL(path.join(workspaceRoot, "apps/server/dist/main.js")).href
)) as typeof import("../../apps/server/dist/main.js");
const { createApplication } = appModule;
const { defaultApplicationPaths } = mainModule;
const clock = { now: () => new Date(fixedNow) };
const application: Application = await createApplication(
  buildBenchmarkConfig({
    dataDirectory,
    managementPort: 41_001,
    artifactPort: 41_002,
    metricsPort: 41_003,
    metricsEnabled: false,
    maxArchiveEntries: 20_000,
  }),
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
