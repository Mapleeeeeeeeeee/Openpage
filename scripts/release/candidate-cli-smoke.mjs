#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { verifyArchive } from "./archive-policy.mjs";
import { ARCHIVE_ASSETS, ARCHIVE_ROOTS } from "./distribution-contract.mjs";

const execFileAsync = promisify(execFile);

function parseArguments(argv) {
  if (argv.length !== 2 || argv[0] !== "--assets" || argv[1].length === 0)
    throw new Error("Usage: node candidate-cli-smoke.mjs --assets DIRECTORY");
  return path.resolve(argv[1]);
}

export async function smokeCandidateCli(assetsDirectory) {
  const temporary = await mkdtemp(
    path.join(tmpdir(), "openpage-candidate-cli-"),
  );
  try {
    const extraction = path.join(temporary, "verified extraction");
    const archivePath = path.join(assetsDirectory, ARCHIVE_ASSETS.cli);
    const manifest = await verifyArchive({
      archivePath,
      product: "cli",
      extractTo: extraction,
    });

    const prefix = path.join(temporary, "relocated prefix");
    const packageDirectory = path.join(
      prefix,
      "share",
      "openpage",
      "versions",
      manifest.version,
      "package",
    );
    await mkdir(path.dirname(packageDirectory), { recursive: true });
    await rename(
      path.join(extraction, ARCHIVE_ROOTS.cli, "package"),
      packageDirectory,
    );
    const binDirectory = path.join(prefix, "bin");
    await mkdir(binDirectory, { recursive: true });
    const page = path.join(binDirectory, "page");
    await symlink(
      path.relative(binDirectory, path.join(packageDirectory, "dist/main.js")),
      page,
    );

    const executionOptions = {
      cwd: temporary,
      encoding: "utf8",
      env: { ...process.env, HOME: path.join(temporary, "home") },
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    };
    await mkdir(executionOptions.env.HOME, { mode: 0o700 });
    const version = await execFileAsync(page, ["--version"], executionOptions);
    assert.equal(version.stderr, "");
    assert.equal(version.stdout, `${manifest.version}\n`);

    const help = await execFileAsync(page, ["--help"], executionOptions);
    assert.equal(help.stderr, "");
    assert.match(help.stdout, /^Usage: page\b/mu);
    return { version: manifest.version };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  smokeCandidateCli(parseArguments(process.argv.slice(2))).catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
