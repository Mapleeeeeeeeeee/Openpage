#!/usr/bin/env node

import { realpath } from "node:fs/promises";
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

if (await isDirectInvocation(process.argv[1])) {
  await main();
}

async function isDirectInvocation(invokedPath: string | undefined) {
  if (invokedPath === undefined) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(await realpath(invokedPath)).href;
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}
