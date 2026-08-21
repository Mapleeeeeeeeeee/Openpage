#!/usr/bin/env node
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION_MANIFESTS = Object.freeze([
  "package.json",
  "apps/cli/package.json",
  "apps/server/package.json",
  "apps/web/package.json",
  "packages/api-client/package.json",
  "packages/artifact-policy/package.json",
  "packages/contracts/package.json",
]);
export const STABLE_VERSION =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;

export function assertStableVersion(version, label = "version") {
  if (typeof version !== "string" || !STABLE_VERSION.test(version)) {
    throw new Error(
      `${label} must be a stable X.Y.Z version without leading zeroes`,
    );
  }
  return version;
}

export async function verifyVersions({ workspaceDirectory, tag } = {}) {
  const root =
    workspaceDirectory ?? fileURLToPath(new URL("../../", import.meta.url));
  const manifests = [];
  for (const relativePath of VERSION_MANIFESTS) {
    let parsed;
    try {
      parsed = JSON.parse(
        await readFile(path.join(root, relativePath), "utf8"),
      );
    } catch (error) {
      throw new Error(
        `Cannot read canonical manifest ${relativePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    manifests.push({
      path: relativePath,
      version: assertStableVersion(parsed.version, `${relativePath} version`),
    });
  }
  const version = manifests[0].version;
  const mismatches = manifests.filter(
    (manifest) => manifest.version !== version,
  );
  if (mismatches.length > 0) {
    throw new Error(
      `Canonical package versions differ from ${version}: ${mismatches.map((item) => `${item.path}=${item.version}`).join(", ")}`,
    );
  }
  if (tag !== undefined && tag !== `v${version}`) {
    throw new Error(
      `Release tag must be exactly v${version}; received ${JSON.stringify(tag)}`,
    );
  }
  return { version, tag: `v${version}`, manifests };
}

async function main(argv) {
  let tag;
  if (argv.length === 2 && argv[0] === "--tag") tag = argv[1];
  else if (argv.length !== 0)
    throw new Error("Usage: node verify-versions.mjs [--tag vX.Y.Z]");
  const result = await verifyVersions({ tag });
  process.stdout.write(
    `${JSON.stringify({ ok: true, version: result.version, tag: result.tag })}\n`,
  );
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
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
