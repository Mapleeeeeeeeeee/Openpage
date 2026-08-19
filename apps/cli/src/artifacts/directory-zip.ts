import {
  constants as fsConstants,
  createWriteStream,
  type BigIntStats,
  type WriteStream,
} from "node:fs";
import { chmod, lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  ArtifactEntryManifest,
  ArtifactPolicyError,
} from "@static-html-publishing/artifact-policy";
import { ZipFile } from "yazl";

import { CliError } from "../cli-error.js";
import {
  artifactInputError,
  isAbortError,
  throwIfAborted,
} from "./artifact-errors.js";
import {
  manageArtifactHandle,
  openVerifiedArtifactHandle,
  type ManagedArtifactHandle,
  type OpenVerifiedArtifactHandle,
} from "./verified-file-handle.js";

const TEMP_DIRECTORY_MODE = 0o700;
const TEMP_FILE_MODE = 0o600;
const ARCHIVE_FILE_MODE = 0o100644;
const COMPRESSION_LEVEL = 6;
const FIXED_ARCHIVE_MTIME = new Date(1980, 0, 1, 0, 0, 0, 0);
const TEMP_DIRECTORY_PREFIX = "openpage-artifact-";
const TEMP_ARCHIVE_FILENAME = "artifact.zip";

type EntrySnapshot = {
  absolutePath: string;
  archivePath: string;
  kind: "directory" | "file";
  device: bigint;
  inode: bigint;
  size: bigint;
  modifiedNanoseconds: bigint;
};

type SafeOpenStrategy = "auto" | "identity-fallback" | "no-follow";

export type DirectoryZipHooks = {
  afterInitialScan?(): Promise<void> | void;
  beforeFileOpen?(archivePath: string): Promise<void> | void;
  afterFileVerified?(archivePath: string): Promise<void> | void;
  afterArchiveWritten?(): Promise<void> | void;
};

export type DirectoryZipOptions = {
  signal: AbortSignal;
  tempParent?: string;
  hooks?: DirectoryZipHooks;
  safeOpenStrategy?: SafeOpenStrategy;
  identityIsStable?(snapshot: EntrySnapshot): boolean;
  openFile?: OpenVerifiedArtifactHandle;
  destinationStreamFactory?: (
    archivePath: string,
  ) => WriteStream | NodeJS.WritableStream;
};

export type DirectoryZipResult = {
  archivePath: string;
  dispose(): Promise<void>;
};

export async function createDirectoryZip(
  sourceDirectory: string,
  options: DirectoryZipOptions,
): Promise<DirectoryZipResult> {
  throwIfAborted(options.signal);
  const initialEntries = await scanDirectory(
    sourceDirectory,
    false,
    options.signal,
  );
  await options.hooks?.afterInitialScan?.();
  throwIfAborted(options.signal);

  const tempParent = options.tempParent ?? tmpdir();
  const tempDirectory = await mkdtemp(
    path.join(tempParent, TEMP_DIRECTORY_PREFIX),
  );
  const archivePath = path.join(tempDirectory, TEMP_ARCHIVE_FILENAME);

  try {
    await chmod(tempDirectory, TEMP_DIRECTORY_MODE);
    await writeArchive(initialEntries, archivePath, options);
    await chmod(archivePath, TEMP_FILE_MODE);
    await options.hooks?.afterArchiveWritten?.();
    throwIfAborted(options.signal);

    const finalEntries = await scanDirectory(
      sourceDirectory,
      true,
      options.signal,
    );
    if (!snapshotListsMatch(initialEntries, finalEntries)) {
      throw artifactInputError(
        "SOURCE_CHANGED",
        "The artifact directory changed while it was being prepared.",
        sourceDirectory,
      );
    }
  } catch (error: unknown) {
    await rm(tempDirectory, { force: true, recursive: true });
    throw normalizeDirectoryError(error, sourceDirectory, options.signal);
  }

  let disposed = false;
  return {
    archivePath,
    async dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      await rm(tempDirectory, { force: true, recursive: true });
    },
  };
}

async function scanDirectory(
  sourceDirectory: string,
  isRescan: boolean,
  signal: AbortSignal,
): Promise<EntrySnapshot[]> {
  const manifest = new ArtifactEntryManifest();
  const snapshots: EntrySnapshot[] = [];

  let rootStats;
  try {
    rootStats = await lstat(sourceDirectory, { bigint: true });
  } catch (error: unknown) {
    throw sourceFilesystemError(error, sourceDirectory, isRescan);
  }
  if (!rootStats.isDirectory()) {
    throw artifactInputError(
      isRescan ? "SOURCE_CHANGED" : "DIRECTORY_REQUIRED",
      isRescan
        ? "The artifact directory changed while it was being prepared."
        : "The artifact path must be a directory.",
      sourceDirectory,
    );
  }
  snapshots.push(
    snapshotFromStats(sourceDirectory, "", "directory", rootStats),
  );

  await visitDirectory(
    sourceDirectory,
    "",
    manifest,
    snapshots,
    isRescan,
    signal,
  );
  try {
    manifest.assertHasRootIndex();
  } catch (error: unknown) {
    if (error instanceof ArtifactPolicyError) {
      throw artifactInputError(
        isRescan ? "SOURCE_CHANGED" : "ROOT_INDEX_REQUIRED",
        isRescan
          ? "The artifact directory changed while it was being prepared."
          : "index.html was not found at the artifact root.",
        sourceDirectory,
        error,
      );
    }
    throw error;
  }

  snapshots.sort(compareSnapshots);
  return snapshots;
}

async function visitDirectory(
  sourceDirectory: string,
  rawRelativeDirectory: string,
  manifest: ArtifactEntryManifest,
  snapshots: EntrySnapshot[],
  isRescan: boolean,
  signal: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const absoluteDirectory =
    rawRelativeDirectory === ""
      ? sourceDirectory
      : path.join(sourceDirectory, ...rawRelativeDirectory.split("/"));

  let names: string[];
  try {
    names = await readdir(absoluteDirectory);
  } catch (error: unknown) {
    throw sourceFilesystemError(error, sourceDirectory, isRescan);
  }
  names.sort(compareStrings);

  for (const name of names) {
    throwIfAborted(signal);
    const rawRelativePath =
      rawRelativeDirectory === "" ? name : `${rawRelativeDirectory}/${name}`;
    const absolutePath = path.join(
      sourceDirectory,
      ...rawRelativePath.split("/"),
    );

    let stats;
    try {
      stats = await lstat(absolutePath, { bigint: true });
    } catch (error: unknown) {
      throw sourceFilesystemError(error, sourceDirectory, isRescan);
    }
    const kind = stats.isDirectory()
      ? "directory"
      : stats.isFile()
        ? "file"
        : null;
    if (kind === null) {
      throw artifactInputError(
        isRescan ? "SOURCE_CHANGED" : "INVALID_ARTIFACT_STRUCTURE",
        isRescan
          ? "The artifact directory changed while it was being prepared."
          : "Artifact directories may contain only regular files and directories.",
        sourceDirectory,
      );
    }

    let validatedPath;
    try {
      validatedPath = manifest.register(rawRelativePath, kind);
    } catch (error: unknown) {
      if (error instanceof ArtifactPolicyError) {
        throw artifactInputError(
          isRescan ? "SOURCE_CHANGED" : "INVALID_ARTIFACT_STRUCTURE",
          isRescan
            ? "The artifact directory changed while it was being prepared."
            : error.message,
          sourceDirectory,
          error,
        );
      }
      throw error;
    }

    snapshots.push(
      snapshotFromStats(absolutePath, validatedPath.relativePath, kind, stats),
    );
    if (kind === "directory") {
      await visitDirectory(
        sourceDirectory,
        rawRelativePath,
        manifest,
        snapshots,
        isRescan,
        signal,
      );
    }
  }
}

async function writeArchive(
  entries: readonly EntrySnapshot[],
  archivePath: string,
  options: DirectoryZipOptions,
): Promise<void> {
  const zipFile = new ZipFile();
  const openHandles = new Set<ManagedArtifactHandle>();
  const pendingOpens = new Set<Promise<void>>();
  let terminalError: Error | null = null;

  const failZip = (error: Error): void => {
    terminalError ??= error;
    (zipFile.outputStream as Readable).destroy(error);
  };
  zipFile.on("error", failZip);

  for (const entry of entries) {
    if (entry.kind !== "file") {
      continue;
    }
    zipFile.addReadStreamLazy(
      entry.archivePath,
      {
        mtime: FIXED_ARCHIVE_MTIME,
        mode: ARCHIVE_FILE_MODE,
        compress: true,
        compressionLevel: COMPRESSION_LEVEL,
        forceDosTimestamp: true,
        size: safeArchiveEntrySize(entry),
      },
      (callback) => {
        const pendingOpen = openVerifiedReadStream(entry, openHandles, options)
          .then((stream) => callback(null, stream))
          .catch((error: unknown) => {
            callback(error, undefined as never);
          });
        pendingOpens.add(pendingOpen);
        const removePendingOpen = (): void => {
          pendingOpens.delete(pendingOpen);
        };
        void pendingOpen.then(removePendingOpen, removePendingOpen);
      },
    );
  }

  const destination =
    options.destinationStreamFactory?.(archivePath) ??
    createWriteStream(archivePath, {
      flags: "wx",
      mode: TEMP_FILE_MODE,
    });

  try {
    throwIfAborted(options.signal);
    zipFile.end();
    await pipeline(zipFile.outputStream as Readable, destination, {
      signal: options.signal,
    });
    if (terminalError !== null) {
      throw terminalError;
    }
  } finally {
    zipFile.off("error", failZip);
    (zipFile.outputStream as Readable).destroy();
    await Promise.allSettled([...pendingOpens]);
    await Promise.allSettled(
      [...openHandles].map(async (handle) => handle.closeOnce()),
    );
  }
}

async function openVerifiedReadStream(
  entry: EntrySnapshot,
  openHandles: Set<ManagedArtifactHandle>,
  options: DirectoryZipOptions,
): Promise<Readable> {
  throwIfAborted(options.signal);
  await options.hooks?.beforeFileOpen?.(entry.archivePath);
  throwIfAborted(options.signal);

  const strategy = resolveSafeOpenStrategy(options.safeOpenStrategy);
  const flags =
    strategy === "no-follow"
      ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
      : fsConstants.O_RDONLY;

  let managedHandle: ManagedArtifactHandle;
  try {
    const openFile = options.openFile ?? openVerifiedArtifactHandle;
    managedHandle = manageArtifactHandle(
      await openFile(entry.absolutePath, flags),
    );
  } catch (error: unknown) {
    throw artifactInputError(
      "SOURCE_CHANGED",
      "An artifact file changed before it could be read.",
      entry.absolutePath,
      error,
    );
  }
  openHandles.add(managedHandle);

  try {
    const openedStats = await managedHandle.handle.stat({ bigint: true });
    const pathStats = await lstat(entry.absolutePath, { bigint: true });
    if (
      !openedStats.isFile() ||
      !pathStats.isFile() ||
      !snapshotMatchesStats(entry, openedStats) ||
      !snapshotMatchesStats(entry, pathStats)
    ) {
      throw artifactInputError(
        "SOURCE_CHANGED",
        "An artifact file changed before it could be read.",
        entry.absolutePath,
      );
    }
    if (
      strategy === "identity-fallback" &&
      !(options.identityIsStable ?? hasStableIdentity)(entry)
    ) {
      throw artifactInputError(
        "SAFE_OPEN_UNAVAILABLE",
        "This platform cannot safely stream the artifact directory.",
        entry.absolutePath,
      );
    }
    await options.hooks?.afterFileVerified?.(entry.archivePath);
    throwIfAborted(options.signal);

    const stream = managedHandle.handle.createReadStream({
      autoClose: false,
      signal: options.signal,
      start: 0,
    });
    return stream;
  } catch (error: unknown) {
    openHandles.delete(managedHandle);
    await managedHandle.closeOnce();
    throw error;
  }
}

function safeArchiveEntrySize(entry: EntrySnapshot): number {
  const size = Number(entry.size);
  if (!Number.isSafeInteger(size)) {
    throw artifactInputError(
      "SAFE_OPEN_UNAVAILABLE",
      "This platform cannot safely represent the artifact file size.",
      entry.absolutePath,
    );
  }
  return size;
}

function resolveSafeOpenStrategy(
  requested: SafeOpenStrategy | undefined,
): Exclude<SafeOpenStrategy, "auto"> {
  if (requested !== undefined && requested !== "auto") {
    if (
      requested === "no-follow" &&
      typeof fsConstants.O_NOFOLLOW !== "number"
    ) {
      return "identity-fallback";
    }
    return requested;
  }
  return process.platform === "win32" ||
    typeof fsConstants.O_NOFOLLOW !== "number"
    ? "identity-fallback"
    : "no-follow";
}

function hasStableIdentity(snapshot: EntrySnapshot): boolean {
  return snapshot.device !== 0n && snapshot.inode !== 0n;
}

function snapshotFromStats(
  absolutePath: string,
  archivePath: string,
  kind: EntrySnapshot["kind"],
  stats: BigIntStats,
): EntrySnapshot {
  return {
    absolutePath,
    archivePath,
    kind,
    device: stats.dev,
    inode: stats.ino,
    size: stats.size,
    modifiedNanoseconds: stats.mtimeNs,
  };
}

function snapshotMatchesStats(
  snapshot: EntrySnapshot,
  stats: BigIntStats,
): boolean {
  return (
    snapshot.device === stats.dev &&
    snapshot.inode === stats.ino &&
    snapshot.size === stats.size &&
    snapshot.modifiedNanoseconds === stats.mtimeNs
  );
}

function snapshotListsMatch(
  left: readonly EntrySnapshot[],
  right: readonly EntrySnapshot[],
): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const candidate = right[index];
      return (
        candidate !== undefined &&
        entry.archivePath === candidate.archivePath &&
        entry.kind === candidate.kind &&
        entry.device === candidate.device &&
        entry.inode === candidate.inode &&
        (entry.kind === "directory" ||
          (entry.size === candidate.size &&
            entry.modifiedNanoseconds === candidate.modifiedNanoseconds))
      );
    })
  );
}

function compareSnapshots(left: EntrySnapshot, right: EntrySnapshot): number {
  return compareStrings(left.archivePath, right.archivePath);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sourceFilesystemError(
  error: unknown,
  sourceDirectory: string,
  isRescan: boolean,
): Error {
  return artifactInputError(
    isRescan ? "SOURCE_CHANGED" : "INPUT_NOT_READABLE",
    isRescan
      ? "The artifact directory changed while it was being prepared."
      : "The artifact directory could not be read.",
    sourceDirectory,
    error,
  );
}

function normalizeDirectoryError(
  error: unknown,
  sourceDirectory: string,
  signal: AbortSignal,
): unknown {
  if (signal.aborted || isAbortError(error)) {
    return signal.reason instanceof Error ? signal.reason : error;
  }
  if (error instanceof CliError) {
    return error;
  }
  return artifactInputError(
    "ARTIFACT_PREPARATION_FAILED",
    "The artifact directory could not be packaged.",
    sourceDirectory,
    error,
  );
}
