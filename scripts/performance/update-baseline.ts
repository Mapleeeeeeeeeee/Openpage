import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  performanceBaselineSchema,
  performanceResultSchema,
} from "./schema.ts";
import { writeBaselineReport } from "./report.ts";

const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));

export async function updateBaseline(input: {
  workspaceRoot: string;
  name: string;
}): Promise<void> {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(input.name)) {
    throw new Error("Baseline name must match ^[a-z0-9][a-z0-9-]{0,63}$");
  }
  const latestPath = path.join(
    input.workspaceRoot,
    "performance-results",
    "latest.json",
  );
  const result = performanceResultSchema.parse(
    JSON.parse(await readFile(latestPath, "utf8")),
  );
  if (result.status !== "complete" || result.profile.overridden) {
    throw new Error(
      "Only a complete standard-profile result can become a baseline",
    );
  }
  const baseline = performanceBaselineSchema.parse({
    schemaVersion: 1,
    name: input.name,
    sourceRunId: result.runId,
    recordedAt: new Date().toISOString(),
    environment: result.environment,
    profile: result.profile,
    workloads: result.workloads,
  });
  await writeBaselineReport(input.workspaceRoot, baseline);
}

function parseName(argv: readonly string[]): string {
  const normalized = argv[0] === "--" ? argv.slice(1) : argv;
  if (
    normalized.length !== 2 ||
    normalized[0] !== "--name" ||
    normalized[1] === undefined
  ) {
    throw new Error("Usage: pnpm perf:baseline:update -- --name <name>");
  }
  return normalized[1];
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  updateBaseline({
    workspaceRoot,
    name: parseName(process.argv.slice(2)),
  }).catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
