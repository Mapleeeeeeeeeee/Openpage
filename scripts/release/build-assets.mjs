#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { gzipSync } from "node:zlib";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  readdir,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  collectTreeEntries,
  createArchiveManifest,
  serializeArchiveManifest,
} from "./archive-manifest.mjs";
import { verifyArchive } from "./archive-policy.mjs";
import { verifyVersions } from "./verify-versions.mjs";

const execFileAsync = promisify(execFile);
export const ASSET_NAMES = Object.freeze([
  "openpage-page-cli.tar.gz",
  "openpage-skills.tar.gz",
  "install-page.sh",
  "checksums.txt",
]);
const CHECKSUM_TARGETS = ASSET_NAMES.slice(0, 3).sort();
const REMOVED_METADATA = new Set([
  ".bin",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".modules.yaml",
  ".package-map.json",
  ".pnpm-workspace-state-v1.json",
]);

function octal(value, width) {
  const encoded = value.toString(8).padStart(width - 1, "0");
  if (encoded.length >= width)
    throw new Error(`Tar numeric field overflow: ${value}`);
  return `${encoded}\0`;
}

function writeField(header, offset, length, value) {
  const bytes = Buffer.from(value);
  if (bytes.length > length) throw new Error(`Tar field overflow: ${value}`);
  bytes.copy(header, offset);
}

function paxRecord(key, value) {
  const body = `${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 2;
  while (true) {
    const next = Buffer.byteLength(body) + String(length).length + 1;
    if (next === length) return Buffer.from(`${length} ${body}`);
    length = next;
  }
}

function splitUstarPath(value) {
  if (Buffer.byteLength(value) <= 100) return { name: value, prefix: "" };
  for (
    let index = value.lastIndexOf("/");
    index > 0;
    index = value.lastIndexOf("/", index - 1)
  ) {
    const prefix = value.slice(0, index);
    const name = value.slice(index + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100)
      return { name, prefix };
  }
  return undefined;
}

function tarHeader({ entryPath, mode, size, type, target = "", epoch }) {
  const header = Buffer.alloc(512);
  const split = splitUstarPath(entryPath) ?? {
    name: `pax-${createHash("sha256").update(entryPath).digest("hex").slice(0, 24)}`,
    prefix: "",
  };
  writeField(header, 0, 100, split.name);
  writeField(header, 100, 8, octal(mode, 8));
  writeField(header, 108, 8, octal(0, 8));
  writeField(header, 116, 8, octal(0, 8));
  writeField(header, 124, 12, octal(size, 12));
  writeField(header, 136, 12, octal(epoch, 12));
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  if (Buffer.byteLength(target) <= 100) writeField(header, 157, 100, target);
  writeField(header, 257, 6, "ustar\0");
  writeField(header, 263, 2, "00");
  writeField(header, 345, 155, split.prefix);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeField(header, 148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  return header;
}

function pad512(bytes) {
  const remainder = bytes.length % 512;
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - remainder);
}

async function tarPartsForEntry(
  rootDirectory,
  archivePath,
  entry,
  epoch,
  index,
) {
  const absolutePath = path.join(rootDirectory, ...entry.path.split("/"));
  const target = entry.type === "symlink" ? await readlink(absolutePath) : "";
  const content =
    entry.type === "file" ? await readFile(absolutePath) : Buffer.alloc(0);
  const pax = [];
  if (splitUstarPath(archivePath) === undefined)
    pax.push(paxRecord("path", archivePath));
  if (entry.type === "symlink" && Buffer.byteLength(target) > 100)
    pax.push(paxRecord("linkpath", target));
  const parts = [];
  if (pax.length > 0) {
    const paxContent = Buffer.concat(pax);
    parts.push(
      tarHeader({
        entryPath: `PaxHeaders/${String(index).padStart(8, "0")}`,
        mode: 0o644,
        size: paxContent.length,
        type: "x",
        epoch,
      }),
      paxContent,
      pad512(paxContent),
    );
  }
  parts.push(
    tarHeader({
      entryPath: archivePath,
      mode: entry.mode,
      size: content.length,
      type:
        entry.type === "directory" ? "5" : entry.type === "symlink" ? "2" : "0",
      target,
      epoch,
    }),
  );
  if (content.length > 0) parts.push(content, pad512(content));
  return parts;
}

export async function createDeterministicArchive({
  sourceDirectory,
  rootName,
  outputPath,
  epoch,
}) {
  const sourceStats = await lstat(sourceDirectory);
  const entries = [
    { path: "", type: "directory", mode: sourceStats.mode & 0o777 },
    ...(await collectTreeEntries(sourceDirectory)),
  ];
  const parts = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    parts.push(
      ...(await tarPartsForEntry(
        sourceDirectory,
        entry.path ? `${rootName}/${entry.path}` : rootName,
        entry,
        epoch,
        index,
      )),
    );
  }
  parts.push(Buffer.alloc(1024));
  const gzip = gzipSync(Buffer.concat(parts), { level: 9, mtime: 0 });
  await writeFile(outputPath, gzip, { mode: 0o644 });
}

async function normalizeTree(rootDirectory, executableRelativePaths) {
  async function visit(directory, relative = "") {
    for (const name of await readdir(directory)) {
      const childRelative = relative ? `${relative}/${name}` : name;
      const child = path.join(directory, name);
      const stats = await lstat(child);
      if (REMOVED_METADATA.has(name)) {
        await rm(child, { recursive: true, force: true });
      } else if (stats.isDirectory()) {
        await chmod(child, 0o755);
        await visit(child, childRelative);
      } else if (stats.isFile()) {
        await chmod(
          child,
          executableRelativePaths.has(childRelative) ? 0o755 : 0o644,
        );
      } else if (!stats.isSymbolicLink()) {
        throw new Error(`Unsupported deployed entry type: ${childRelative}`);
      }
    }
  }
  await chmod(rootDirectory, 0o755);
  await visit(rootDirectory);
}

async function addManifest(rootDirectory, product, version) {
  const manifest = await createArchiveManifest({
    rootDirectory,
    product,
    version,
  });
  await writeFile(
    path.join(rootDirectory, "manifest.json"),
    serializeArchiveManifest(manifest),
    { mode: 0o644 },
  );
  return manifest;
}

async function sha256(pathname) {
  return createHash("sha256")
    .update(await readFile(pathname))
    .digest("hex");
}

async function buildCli({
  workspaceDirectory,
  temporaryDirectory,
  outputDirectory,
  version,
  epoch,
  pnpmCommand,
}) {
  const root = path.join(temporaryDirectory, "openpage-page-cli");
  const packageDirectory = path.join(root, "package");
  await mkdir(root, { recursive: true, mode: 0o755 });
  await execFileAsync(
    pnpmCommand,
    [
      "--config.inject-workspace-packages=true",
      "--filter",
      "@static-html-publishing/cli",
      "deploy",
      "--prod",
      packageDirectory,
    ],
    { cwd: workspaceDirectory, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
  );
  await normalizeTree(packageDirectory, new Set(["dist/main.js"]));
  const packageJson = JSON.parse(
    await readFile(path.join(packageDirectory, "package.json"), "utf8"),
  );
  if (
    packageJson.version !== version ||
    packageJson.bin?.page !== "./dist/main.js"
  )
    throw new Error("Deployed CLI package identity is invalid");
  const { stdout } = await execFileAsync(
    process.execPath,
    [path.join(packageDirectory, "dist", "main.js"), "--version"],
    { encoding: "utf8" },
  );
  if (stdout.trim() !== version)
    throw new Error(
      `Deployed page --version mismatch: ${JSON.stringify(stdout.trim())}`,
    );
  await addManifest(root, "cli", version);
  const outputPath = path.join(outputDirectory, ASSET_NAMES[0]);
  await createDeterministicArchive({
    sourceDirectory: root,
    rootName: "openpage-page-cli",
    outputPath,
    epoch,
  });
  await verifyArchive({ archivePath: outputPath, product: "cli" });
}

async function buildSkills({
  workspaceDirectory,
  temporaryDirectory,
  outputDirectory,
  version,
  epoch,
}) {
  const root = path.join(temporaryDirectory, "openpage-skills");
  await mkdir(root, { recursive: true, mode: 0o755 });
  for (const name of ["openpage-admin", "openpage-publish"]) {
    await cp(
      path.join(workspaceDirectory, "skills", name),
      path.join(root, name),
      { recursive: true, dereference: false, errorOnExist: true },
    );
  }
  await normalizeTree(root, new Set());
  await addManifest(root, "skills", version);
  const outputPath = path.join(outputDirectory, ASSET_NAMES[1]);
  await createDeterministicArchive({
    sourceDirectory: root,
    rootName: "openpage-skills",
    outputPath,
    epoch,
  });
  await verifyArchive({ archivePath: outputPath, product: "skills" });
}

export async function buildReleaseAssets({
  workspaceDirectory,
  outputDirectory,
  tag,
  epoch = Number(process.env.SOURCE_DATE_EPOCH ?? "0"),
  pnpmCommand = "pnpm",
}) {
  if (!Number.isSafeInteger(epoch) || epoch < 0)
    throw new Error("SOURCE_DATE_EPOCH must be a non-negative integer");
  const versions = await verifyVersions({ workspaceDirectory, tag });
  await mkdir(outputDirectory, { recursive: true });
  const existing = await readdir(outputDirectory);
  if (existing.length > 0)
    throw new Error("Release output directory must be empty");
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "openpage-release-"),
  );
  try {
    await buildCli({
      workspaceDirectory,
      temporaryDirectory,
      outputDirectory,
      version: versions.version,
      epoch,
      pnpmCommand,
    });
    await buildSkills({
      workspaceDirectory,
      temporaryDirectory,
      outputDirectory,
      version: versions.version,
      epoch,
    });
    const installerSource = path.join(workspaceDirectory, "install-page.sh");
    await cp(installerSource, path.join(outputDirectory, "install-page.sh"), {
      force: false,
      errorOnExist: true,
    });
    await chmod(path.join(outputDirectory, "install-page.sh"), 0o755);
    const rows = [];
    for (const name of CHECKSUM_TARGETS)
      rows.push(`${await sha256(path.join(outputDirectory, name))}  ${name}`);
    await writeFile(
      path.join(outputDirectory, "checksums.txt"),
      `${rows.join("\n")}\n`,
      { mode: 0o644 },
    );
    return {
      version: versions.version,
      assets: ASSET_NAMES.map((name) => path.join(outputDirectory, name)),
    };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function main(argv) {
  let outputDirectory;
  let tag;
  for (let index = 0; index < argv.length; index += 2) {
    if (argv[index] === "--output" && argv[index + 1] !== undefined)
      outputDirectory = path.resolve(argv[index + 1]);
    else if (argv[index] === "--tag" && argv[index + 1] !== undefined)
      tag = argv[index + 1];
    else
      throw new Error(
        "Usage: node build-assets.mjs --output DIR [--tag vX.Y.Z]",
      );
  }
  if (outputDirectory === undefined)
    throw new Error("Usage: node build-assets.mjs --output DIR [--tag vX.Y.Z]");
  const workspaceDirectory = fileURLToPath(new URL("../../", import.meta.url));
  const result = await buildReleaseAssets({
    workspaceDirectory,
    outputDirectory,
    tag,
  });
  process.stdout.write(
    `${JSON.stringify({ ok: true, version: result.version, assets: ASSET_NAMES })}\n`,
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
