#!/usr/bin/env node

import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { getUnsupportedNodeRuntimeDiagnostic } from "./runtime/node-runtime.js";

export async function main(argv: readonly string[] = process.argv.slice(2)) {
  const runtimeDiagnostic = getUnsupportedNodeRuntimeDiagnostic(
    process.versions.node,
  );
  if (runtimeDiagnostic !== null) {
    process.stderr.write(`${runtimeDiagnostic}\n`);
    process.exitCode = 1;
    return;
  }

  const [{ runCli }, { createSignalContext }] = await Promise.all([
    import("./cli.js"),
    import("./runtime/signal-context.js"),
  ]);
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
