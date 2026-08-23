#!/usr/bin/env node
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LICENSE_IDENTIFIER,
  STABLE_VERSION_PATTERN,
} from "./distribution-contract.mjs";

export const VERSION_MANIFESTS = Object.freeze([
  "package.json",
  "apps/cli/package.json",
  "apps/server/package.json",
  "apps/web/package.json",
  "packages/api-client/package.json",
  "packages/artifact-policy/package.json",
  "packages/contracts/package.json",
]);
export const STABLE_VERSION = STABLE_VERSION_PATTERN;

export function assertStableVersion(version, label = "version") {
  if (typeof version !== "string" || !STABLE_VERSION.test(version)) {
    throw new Error(
      `${label} must be a stable X.Y.Z version without leading zeroes`,
    );
  }
  return version;
}

export function assertStableTag(tag, label = "tag") {
  if (typeof tag !== "string" || !tag.startsWith("v")) {
    throw new Error(`${label} must be a stable vX.Y.Z tag`);
  }
  assertStableVersion(tag.slice(1), label);
  return tag;
}

export function compareStableVersions(left, right) {
  const leftParts = assertStableVersion(left, "left version").split(".");
  const rightParts = assertStableVersion(right, "right version").split(".");
  for (let index = 0; index < leftParts.length; index += 1) {
    if (leftParts[index].length !== rightParts[index].length)
      return leftParts[index].length < rightParts[index].length ? -1 : 1;
    if (leftParts[index] !== rightParts[index])
      return leftParts[index] < rightParts[index] ? -1 : 1;
  }
  return 0;
}

export function selectPreviousStableRelease(releases, currentTag) {
  assertStableTag(currentTag, "current tag");
  if (!Array.isArray(releases)) throw new Error("releases must be an array");
  const currentVersion = currentTag.slice(1);
  let previousTag;
  for (const release of releases.flat()) {
    if (
      release === null ||
      typeof release !== "object" ||
      release.draft !== false ||
      release.prerelease !== false ||
      typeof release.tag_name !== "string"
    )
      continue;
    try {
      assertStableTag(release.tag_name, "release tag");
    } catch {
      continue;
    }
    const version = release.tag_name.slice(1);
    if (compareStableVersions(version, currentVersion) >= 0) continue;
    if (
      previousTag === undefined ||
      compareStableVersions(version, previousTag.slice(1)) > 0
    )
      previousTag = release.tag_name;
  }
  return previousTag;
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
      license: parsed.license,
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
  const licenseMismatches = manifests.filter(
    (manifest) => manifest.license !== LICENSE_IDENTIFIER,
  );
  if (licenseMismatches.length > 0) {
    throw new Error(
      `Canonical package licenses must all be ${LICENSE_IDENTIFIER}: ${licenseMismatches.map((item) => `${item.path}=${JSON.stringify(item.license)}`).join(", ")}`,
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
