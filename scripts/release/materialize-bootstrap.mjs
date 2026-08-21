#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  mkdir,
  readFile,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createArchiveManifest,
  serializeArchiveManifest,
} from "./archive-manifest.mjs";
import { OWNER_IDENTITY } from "./distribution-contract.mjs";

const VERSION = "0.0.0";
const BOOTSTRAP_ASSET_SHA256 = "0".repeat(64);

function json(value) {
  return `${JSON.stringify(value)}\n`;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function materializeBootstrap({ prefix, workspaceDirectory }) {
  if (!path.isAbsolute(prefix)) throw new Error("--prefix must be absolute");
  const fixture = path.join(
    workspaceDirectory,
    "scripts/release/fixtures/bootstrap-v0.0.0/package",
  );
  const versionDirectory = path.join(
    prefix,
    "share/openpage/versions",
    VERSION,
  );
  const packageDirectory = path.join(versionDirectory, "package");
  const distDirectory = path.join(packageDirectory, "dist");
  const control = path.join(prefix, "share/.openpage-installer");

  await mkdir(distDirectory, { recursive: true, mode: 0o755 });
  await mkdir(path.join(control, "transactions"), {
    recursive: true,
    mode: 0o700,
  });
  await mkdir(path.join(prefix, "bin"), { recursive: true, mode: 0o755 });
  await cp(
    path.join(fixture, "package.json"),
    path.join(packageDirectory, "package.json"),
  );
  await cp(path.join(fixture, "main.mjs"), path.join(distDirectory, "main.js"));
  await chmod(packageDirectory, 0o755);
  await chmod(versionDirectory, 0o755);
  await chmod(distDirectory, 0o755);
  await chmod(path.join(packageDirectory, "package.json"), 0o644);
  await chmod(path.join(distDirectory, "main.js"), 0o755);

  const manifest = await createArchiveManifest({
    rootDirectory: versionDirectory,
    product: "cli",
    version: VERSION,
  });
  const manifestBytes = Buffer.from(serializeArchiveManifest(manifest));
  await writeFile(path.join(versionDirectory, "manifest.json"), manifestBytes, {
    mode: 0o644,
  });
  await writeFile(
    path.join(versionDirectory, ".openpage-owner.json"),
    json({
      schemaVersion: 1,
      owner: OWNER_IDENTITY,
      version: VERSION,
      assetSha256: BOOTSTRAP_ASSET_SHA256,
      manifestSha256: sha256(manifestBytes),
      transactionId: "bootstrap-v0.0.0",
    }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(control, "owner.json"),
    json({ schemaVersion: 1, owner: OWNER_IDENTITY, canonicalPrefix: prefix }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(prefix, "share/openpage/install-state.json"),
    json({
      schemaVersion: 1,
      owner: OWNER_IDENTITY,
      canonicalPrefix: prefix,
      currentVersion: VERSION,
      cliAssetSha256: BOOTSTRAP_ASSET_SHA256,
      installerVersion: VERSION,
    }),
    { mode: 0o600 },
  );
  await symlink("versions/0.0.0", path.join(prefix, "share/openpage/current"));
  await symlink(
    "../share/openpage/current/package/dist/main.js",
    path.join(prefix, "bin/page"),
  );
  return { prefix, version: VERSION, versionDirectory };
}

async function main(argv) {
  if (argv.length !== 2 || argv[0] !== "--prefix")
    throw new Error(
      "Usage: node materialize-bootstrap.mjs --prefix ABSOLUTE_PATH",
    );
  const workspaceDirectory = fileURLToPath(new URL("../../", import.meta.url));
  const result = await materializeBootstrap({
    prefix: path.normalize(argv[1]),
    workspaceDirectory,
  });
  process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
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
