import path from "node:path";
import { pathToFileURL } from "node:url";

import { freshProcessPeakRssBytes } from "./resource-sampler.ts";

const packageDirectory = process.env.PERF_CLI_PACKAGE_DIR;
if (packageDirectory === undefined || process.send === undefined) {
  throw new Error("CLI benchmark child requires package directory and IPC");
}

const { runCli } = await import(
  pathToFileURL(path.join(packageDirectory, "dist", "cli.js")).href
);
const arguments_ = JSON.parse(
  process.env.PERF_CLI_ARGUMENTS ?? "[]",
) as string[];
const cwd = process.env.PERF_CLI_CWD;
if (cwd === undefined) throw new Error("CLI benchmark child requires cwd");

let stdout = "";
let stderr = "";
let peakRssBytes = process.memoryUsage().rss;
const sampler = setInterval(() => {
  peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
}, 10);
const cpuBefore = process.cpuUsage();
const exitCode = await runCli(arguments_, {
  cwd,
  environment: process.env,
  stdout: {
    write(chunk: string | Uint8Array) {
      stdout += String(chunk);
      return true;
    },
  },
  stderr: {
    write(chunk: string | Uint8Array) {
      stderr += String(chunk);
      return true;
    },
  },
});
const cpu = process.cpuUsage(cpuBefore);
clearInterval(sampler);
const currentRssBytes = process.memoryUsage().rss;
peakRssBytes = Math.max(peakRssBytes, currentRssBytes);
peakRssBytes = freshProcessPeakRssBytes(peakRssBytes);
process.send(
  {
    type: "cliResult",
    result: {
      exitCode,
      stdout,
      stderr,
      cpuUserSeconds: cpu.user / 1e6,
      cpuSystemSeconds: cpu.system / 1e6,
      currentRssBytes,
      peakRssBytes,
    },
  },
  () => process.exit(exitCode),
);
