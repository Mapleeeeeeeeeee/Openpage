import { type BigIntStats, type ReadStream } from "node:fs";
import { open } from "node:fs/promises";

export interface VerifiedArtifactHandle {
  readonly fd: number;
  stat(options: { bigint: true }): Promise<BigIntStats>;
  createReadStream(options: {
    autoClose?: boolean;
    signal?: AbortSignal;
    start?: number;
  }): ReadStream;
  close(): Promise<void>;
}

export type OpenVerifiedArtifactHandle = (
  filePath: string,
  flags: number,
) => Promise<VerifiedArtifactHandle>;

export const openVerifiedArtifactHandle: OpenVerifiedArtifactHandle = async (
  filePath,
  flags,
) => open(filePath, flags);

export type ManagedArtifactHandle = {
  handle: VerifiedArtifactHandle;
  closeOnce(): Promise<void>;
};

export function manageArtifactHandle(
  handle: VerifiedArtifactHandle,
): ManagedArtifactHandle {
  let closePromise: Promise<void> | null = null;
  return {
    handle,
    closeOnce() {
      closePromise ??= handle.close();
      return closePromise;
    },
  };
}
