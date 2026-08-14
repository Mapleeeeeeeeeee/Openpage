import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";

import { contentTypeForPath } from "./upload-policy.js";

const ENCODED_PATH_SEPARATOR = /%(?:2f|5c)/iu;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type ReadArtifact = {
  openStream: () => Readable;
  size: number;
  mtimeMs: number;
  contentType: string;
  etag: string;
};

export interface ArtifactReader {
  read(siteId: string, deploymentId: string, rawArtifactPath: string): Promise<ReadArtifact | null>;
}

export class FilesystemArtifactReader implements ArtifactReader {
  readonly #artifactsDirectory: string;

  constructor(dataDirectory: string) {
    this.#artifactsDirectory = path.resolve(dataDirectory, "artifacts");
  }

  async read(siteId: string, deploymentId: string, rawArtifactPath: string): Promise<ReadArtifact | null> {
    if (!UUID_PATTERN.test(siteId) || !UUID_PATTERN.test(deploymentId)) {
      return null;
    }
    const relativePath = this.#resolveRelativePath(rawArtifactPath);
    if (relativePath === null) {
      return null;
    }
    const contentType = contentTypeForPath(relativePath);
    if (contentType === null) {
      return null;
    }

    const deploymentRoot = path.join(this.#artifactsDirectory, siteId, deploymentId);
    const candidatePath = path.resolve(deploymentRoot, ...relativePath.split("/"));
    if (!candidatePath.startsWith(`${deploymentRoot}${path.sep}`)) {
      return null;
    }

    try {
      let currentPath = deploymentRoot;
      const rootStat = await lstat(currentPath);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        return null;
      }
      for (const segment of relativePath.split("/").slice(0, -1)) {
        currentPath = path.join(currentPath, segment);
        const segmentStat = await lstat(currentPath);
        if (!segmentStat.isDirectory() || segmentStat.isSymbolicLink()) {
          return null;
        }
      }
      const fileStat = await lstat(candidatePath);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
        return null;
      }

      const etagHash = createHash("sha256")
        .update(deploymentId)
        .update("\0")
        .update(relativePath)
        .update("\0")
        .update(String(fileStat.size))
        .update("\0")
        .update(String(fileStat.mtimeMs))
        .digest("base64url");
      return {
        openStream: () => createReadStream(candidatePath),
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        contentType,
        etag: `"${etagHash}"`,
      };
    } catch (error: unknown) {
      if (this.#isMissingPathError(error)) {
        return null;
      }
      throw error;
    }
  }

  #resolveRelativePath(rawArtifactPath: string): string | null {
    if (ENCODED_PATH_SEPARATOR.test(rawArtifactPath)) {
      return null;
    }
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawArtifactPath);
    } catch (error: unknown) {
      if (error instanceof URIError) {
        return null;
      }
      throw error;
    }

    if (decodedPath === "" || decodedPath === "/") {
      return "index.html";
    }
    if (decodedPath.includes("\0") || decodedPath.includes("\\") || path.posix.isAbsolute(decodedPath)) {
      return null;
    }
    const hasDirectorySuffix = decodedPath.endsWith("/");
    const rawSegments = (hasDirectorySuffix ? decodedPath.slice(0, -1) : decodedPath).split("/");
    if (rawSegments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      return null;
    }
    const segments = rawSegments.map((segment) => segment.normalize("NFC"));
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      return null;
    }
    if (hasDirectorySuffix) {
      segments.push("index.html");
    }
    return segments.join("/");
  }

  #isMissingPathError(error: unknown): boolean {
    return (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP")
    );
  }
}
