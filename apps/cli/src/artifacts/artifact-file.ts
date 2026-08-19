import { createWriteStream, openAsBlob } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import type { VerifiedArtifactHandle } from "./verified-file-handle.js";

const TEMP_DIRECTORY_MODE = 0o700;
const TEMP_FILE_MODE = 0o600;
const TEMP_DIRECTORY_PREFIX = "openpage-file-";
const TEMP_FILENAME = "source.bin";

export type ArtifactBlobLease = {
  blob: Blob;
  dispose(): Promise<void>;
};

export interface ArtifactFileFactory {
  openVerified(
    handle: VerifiedArtifactHandle,
    contentType: string,
    signal: AbortSignal,
  ): Promise<ArtifactBlobLease>;
}

export type NodeArtifactFileFactoryOptions = {
  tempParent?: string;
  descriptorPathForFd?: (fd: number) => string | null;
};

export class NodeArtifactFileFactory implements ArtifactFileFactory {
  readonly #tempParent: string;
  readonly #descriptorPathForFd: (fd: number) => string | null;

  constructor(options: NodeArtifactFileFactoryOptions = {}) {
    this.#tempParent = options.tempParent ?? tmpdir();
    this.#descriptorPathForFd =
      options.descriptorPathForFd ?? descriptorPathForPlatform;
  }

  async openVerified(
    handle: VerifiedArtifactHandle,
    contentType: string,
    signal: AbortSignal,
  ): Promise<ArtifactBlobLease> {
    const descriptorPath = this.#descriptorPathForFd(handle.fd);
    if (descriptorPath !== null) {
      const blob = await openAsBlob(descriptorPath, { type: contentType });
      return { blob, async dispose() {} };
    }

    const tempDirectory = await mkdtemp(
      path.join(this.#tempParent, TEMP_DIRECTORY_PREFIX),
    );
    const tempPath = path.join(tempDirectory, TEMP_FILENAME);
    try {
      await chmod(tempDirectory, TEMP_DIRECTORY_MODE);
      await pipeline(
        handle.createReadStream({ autoClose: false, signal, start: 0 }),
        createWriteStream(tempPath, { flags: "wx", mode: TEMP_FILE_MODE }),
        { signal },
      );
      await chmod(tempPath, TEMP_FILE_MODE);
      const blob = await openAsBlob(tempPath, { type: contentType });
      let disposed = false;
      return {
        blob,
        async dispose() {
          if (disposed) {
            return;
          }
          disposed = true;
          await rm(tempDirectory, { force: true, recursive: true });
        },
      };
    } catch (error: unknown) {
      await rm(tempDirectory, { force: true, recursive: true });
      throw error;
    }
  }
}

export function createArtifactFile(
  blob: Blob,
  sourceFilename: string,
  contentType: string,
): File {
  return new File([blob], sourceFilename, { type: contentType });
}

export function descriptorPathForPlatform(
  fd: number,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "linux") {
    return `/proc/self/fd/${fd}`;
  }
  if (platform !== "win32") {
    return `/dev/fd/${fd}`;
  }
  return null;
}
