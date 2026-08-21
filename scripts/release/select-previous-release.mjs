#!/usr/bin/env node
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { selectPreviousStableRelease } from "./verify-versions.mjs";

export async function selectPreviousRelease({
  releasesFile,
  currentTag,
  artifactFile,
  githubOutputFile,
}) {
  const releases = JSON.parse(await readFile(releasesFile, "utf8"));
  const previousTag = selectPreviousStableRelease(releases, currentTag) ?? "";
  const artifact = {
    schemaVersion: 1,
    currentTag,
    previousTag: previousTag || null,
  };
  await writeFile(artifactFile, `${JSON.stringify(artifact)}\n`, {
    mode: 0o644,
  });
  await writeFile(githubOutputFile, `tag=${previousTag}\n`, { flag: "a" });
  return artifact;
}

function parseArguments(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (
      ![
        "--releases",
        "--current-tag",
        "--artifact",
        "--github-output",
      ].includes(flag) ||
      value === undefined ||
      Object.hasOwn(values, flag)
    ) {
      throw new Error(
        "Usage: node select-previous-release.mjs --releases FILE --current-tag vX.Y.Z --artifact FILE --github-output FILE",
      );
    }
    values[flag] = value;
  }
  for (const flag of [
    "--releases",
    "--current-tag",
    "--artifact",
    "--github-output",
  ]) {
    if (values[flag] === undefined) throw new Error(`${flag} is required`);
  }
  return {
    releasesFile: path.resolve(values["--releases"]),
    currentTag: values["--current-tag"],
    artifactFile: path.resolve(values["--artifact"]),
    githubOutputFile: path.resolve(values["--github-output"]),
  };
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
  selectPreviousRelease(parseArguments(process.argv.slice(2))).catch(
    (error) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
