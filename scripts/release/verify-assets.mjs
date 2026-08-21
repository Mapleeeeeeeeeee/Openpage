#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  lstat,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  ARCHIVE_ASSETS,
  ARCHIVE_ROOTS,
  ASSET_NAMES,
  CHECKSUMS_ASSET,
  CHECKSUM_TARGETS,
  INSTALLER_ASSET,
  DISTRIBUTION_CONTRACT,
} from "./distribution-contract.mjs";
import { verifyArchive } from "./archive-policy.mjs";
import { assertStableVersion } from "./verify-versions.mjs";

const execFileAsync = promisify(execFile);

export function parseChecksums(text) {
  if (typeof text !== "string" || !text.endsWith("\n"))
    throw new Error("checksums.txt must end with one newline");
  const lines = text.slice(0, -1).split("\n");
  if (lines.length !== CHECKSUM_TARGETS.length)
    throw new Error(
      `${CHECKSUMS_ASSET} must contain exactly ${CHECKSUM_TARGETS.length} rows`,
    );
  const result = new Map();
  for (const line of lines) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9._-]+)$/u.exec(line);
    if (match === null)
      throw new Error(`Invalid checksum row: ${JSON.stringify(line)}`);
    if (!CHECKSUM_TARGETS.includes(match[2]))
      throw new Error(`Unknown checksum asset: ${match[2]}`);
    if (result.has(match[2]))
      throw new Error(`Duplicate checksum asset: ${match[2]}`);
    result.set(match[2], match[1]);
  }
  if (
    CHECKSUM_TARGETS.some(
      (name, index) =>
        lines[index].endsWith(`  ${name}`) === false || !result.has(name),
    )
  ) {
    throw new Error(
      "Checksum rows must contain the fixed assets in bytewise filename order",
    );
  }
  return result;
}

async function digest(filePath) {
  return createHash("sha256")
    .update(await readFile(filePath))
    .digest("hex");
}

export async function verifyReleaseAssets({
  assetsDirectory,
  expectedVersion,
}) {
  const names = (await readdir(assetsDirectory)).sort();
  if (
    names.length !== ASSET_NAMES.length ||
    names.some((name, index) => name !== [...ASSET_NAMES].sort()[index])
  ) {
    throw new Error(`Release asset allowlist mismatch: ${names.join(", ")}`);
  }
  const checksums = parseChecksums(
    await readFile(path.join(assetsDirectory, CHECKSUMS_ASSET), "utf8"),
  );
  for (const [name, expected] of checksums) {
    const actual = await digest(path.join(assetsDirectory, name));
    if (actual !== expected) throw new Error(`Checksum mismatch for ${name}`);
  }
  const installer = path.join(assetsDirectory, INSTALLER_ASSET);
  const installerStats = await lstat(installer);
  if (!installerStats.isFile() || (installerStats.mode & 0o777) !== 0o755)
    throw new Error("install-page.sh must be a mode 0755 regular file");
  await execFileAsync("sh", ["-n", installer], { encoding: "utf8" });

  const extractionDirectory = await mkdtemp(
    path.join(tmpdir(), "openpage-assets-verify-"),
  );
  try {
    const cliExtract = path.join(extractionDirectory, "cli");
    const skillsExtract = path.join(extractionDirectory, "skills");
    const [cliManifest, skillsManifest] = await Promise.all([
      verifyArchive({
        archivePath: path.join(assetsDirectory, ARCHIVE_ASSETS.cli),
        product: "cli",
        extractTo: cliExtract,
      }),
      verifyArchive({
        archivePath: path.join(assetsDirectory, ARCHIVE_ASSETS.skills),
        product: "skills",
        extractTo: skillsExtract,
      }),
    ]);
    if (cliManifest.version !== skillsManifest.version)
      throw new Error("CLI and Skills archive versions differ");
    const version = assertStableVersion(cliManifest.version, "archive version");
    if (expectedVersion !== undefined && version !== expectedVersion)
      throw new Error(
        `Archive version ${version} does not equal expected ${expectedVersion}`,
      );
    const cliRoot = path.join(cliExtract, ARCHIVE_ROOTS.cli, "package");
    const packageJson = JSON.parse(
      await readFile(path.join(cliRoot, "package.json"), "utf8"),
    );
    if (
      packageJson.version !== version ||
      packageJson.bin?.page !== "./dist/main.js"
    )
      throw new Error("Extracted CLI package identity mismatch");
    const main = path.join(cliRoot, "dist", "main.js");
    const versionResult = await execFileAsync(
      process.execPath,
      [main, "--version"],
      { encoding: "utf8" },
    );
    if (versionResult.stdout.trim() !== version)
      throw new Error("Extracted page --version mismatch");
    await execFileAsync(process.execPath, [main, "--help"], {
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
    });
    return { version, checksums: Object.fromEntries(checksums) };
  } finally {
    await rm(extractionDirectory, { recursive: true, force: true });
  }
}

async function main(argv) {
  let assetsDirectory;
  let expectedVersion;
  for (let index = 0; index < argv.length; index += 2) {
    if (argv[index] === "--assets" && argv[index + 1] !== undefined)
      assetsDirectory = path.resolve(argv[index + 1]);
    else if (argv[index] === "--version" && argv[index + 1] !== undefined)
      expectedVersion = argv[index + 1];
    else
      throw new Error(
        "Usage: node verify-assets.mjs --assets DIR [--version X.Y.Z]",
      );
  }
  if (assetsDirectory === undefined)
    throw new Error(
      "Usage: node verify-assets.mjs --assets DIR [--version X.Y.Z]",
    );
  const result = await verifyReleaseAssets({
    assetsDirectory,
    expectedVersion,
  });
  process.stdout.write(
    `${JSON.stringify({ ok: true, version: result.version, distribution: DISTRIBUTION_CONTRACT })}\n`,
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
