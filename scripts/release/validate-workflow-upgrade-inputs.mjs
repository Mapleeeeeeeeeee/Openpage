#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import process from "node:process";
import {
  INSTALLER_ASSET,
  SAFE_ASSET_NAME_PATTERN,
} from "./distribution-contract.mjs";
import { assertStableTag } from "./verify-versions.mjs";

export function validateWorkflowUpgradeInputs({ tag, installerAsset }) {
  assertStableTag(tag, "tag");
  if (tag === "v0.0.0")
    throw new Error("candidate must be newer than bootstrap");
  if (
    typeof installerAsset !== "string" ||
    !SAFE_ASSET_NAME_PATTERN.test(installerAsset) ||
    installerAsset !== INSTALLER_ASSET
  )
    throw new Error("installer asset does not match verified metadata");
  return { tag, installerAsset };
}

function parseArguments(argv) {
  if (
    argv.length !== 4 ||
    argv[0] !== "--tag" ||
    argv[2] !== "--installer-asset"
  )
    throw new Error(
      "Usage: node validate-workflow-upgrade-inputs.mjs --tag vX.Y.Z --installer-asset NAME",
    );
  return { tag: argv[1], installerAsset: argv[3] };
}

async function isDirectInvocation() {
  if (process.argv[1] === undefined) return false;
  try {
    return (
      (await realpath(process.argv[1])) ===
      (await realpath(new URL(import.meta.url)))
    );
  } catch {
    return false;
  }
}

if (await isDirectInvocation()) {
  try {
    validateWorkflowUpgradeInputs(parseArguments(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
