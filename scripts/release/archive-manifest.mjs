import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import path from "node:path";
import { ARCHIVE_SCHEMA_VERSION } from "./distribution-contract.mjs";

export { ARCHIVE_SCHEMA_VERSION };

export function compareArchivePaths(left, right) {
  return Buffer.from(left).compare(Buffer.from(right));
}

function modeOf(stats) {
  return stats.mode & 0o777;
}

export async function sha256File(filePath) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(filePath, {
    highWaterMark: 64 * 1024,
  }))
    digest.update(chunk);
  return digest.digest("hex");
}

export async function collectTreeEntries(rootDirectory) {
  const entries = [];

  async function visit(relativeDirectory) {
    const absoluteDirectory = path.join(rootDirectory, relativeDirectory);
    const children = await readdir(absoluteDirectory, { encoding: "utf8" });
    children.sort(compareArchivePaths);
    for (const name of children) {
      const relativePath = relativeDirectory
        ? `${relativeDirectory}/${name}`
        : name;
      const absolutePath = path.join(rootDirectory, relativePath);
      const stats = await lstat(absolutePath);
      if (stats.isDirectory()) {
        entries.push({
          path: relativePath,
          type: "directory",
          mode: modeOf(stats),
        });
        await visit(relativePath);
      } else if (stats.isFile()) {
        entries.push({
          path: relativePath,
          type: "file",
          mode: modeOf(stats),
          size: stats.size,
          sha256: await sha256File(absolutePath),
        });
      } else if (stats.isSymbolicLink()) {
        entries.push({
          path: relativePath,
          type: "symlink",
          mode: 0o777,
          target: await readlink(absolutePath),
        });
      } else {
        throw new Error(`Unsupported filesystem entry type: ${relativePath}`);
      }
    }
  }

  await visit("");
  return entries.sort((left, right) =>
    compareArchivePaths(left.path, right.path),
  );
}

export async function createArchiveManifest({
  rootDirectory,
  product,
  version,
}) {
  if (product !== "cli" && product !== "skills") {
    throw new Error(`Unsupported archive product: ${product}`);
  }
  return {
    schemaVersion: ARCHIVE_SCHEMA_VERSION,
    product,
    version,
    entries: await collectTreeEntries(rootDirectory),
  };
}

export function serializeArchiveManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
