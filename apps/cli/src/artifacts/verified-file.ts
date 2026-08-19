import { type BigIntStats, type ReadStream } from "node:fs";
import { open } from "node:fs/promises";

export interface FileIdentity {
  readonly device: bigint;
  readonly inode: bigint;
  readonly size: bigint;
  readonly modifiedNanoseconds: bigint;
}

export function snapshotFileIdentity(stats: BigIntStats): FileIdentity {
  return {
    device: stats.dev,
    inode: stats.ino,
    size: stats.size,
    modifiedNanoseconds: stats.mtimeNs,
  };
}

export function fileIdentitiesMatch(
  left: FileIdentity,
  right: FileIdentity,
): boolean {
  return (
    left.device === right.device &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.modifiedNanoseconds === right.modifiedNanoseconds
  );
}

export function fileIdentityMatchesStats(
  identity: FileIdentity,
  stats: BigIntStats,
): boolean {
  return fileIdentitiesMatch(identity, snapshotFileIdentity(stats));
}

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
