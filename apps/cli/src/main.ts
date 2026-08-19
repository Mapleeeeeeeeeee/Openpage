#!/usr/bin/env node

import { pathToFileURL } from "node:url";

import { runCli } from "./cli.js";
import { createSignalContext } from "./runtime/signal-context.js";

export async function main(argv: readonly string[] = process.argv.slice(2)) {
  const signalContext = createSignalContext();
  try {
    process.exitCode = await runCli(argv, { signalContext });
  } finally {
    signalContext.dispose();
  }
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
