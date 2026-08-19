import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";

import { CliError } from "../cli-error.js";
import {
  createArtifactFile,
  NodeArtifactFileFactory,
  type ArtifactFileFactory,
} from "./artifact-file.js";
import {
  artifactInputError,
  isAbortError,
  throwIfAborted,
} from "./artifact-errors.js";
import {
  createDirectoryZip,
  type DirectoryZipHooks,
  type DirectoryZipResult,
} from "./directory-zip.js";
import {
  manageArtifactHandle,
  openVerifiedArtifactHandle,
  type ManagedArtifactHandle,
  type OpenVerifiedArtifactHandle,
} from "./verified-file-handle.js";
import {
  matchesZipSourceIdentity,
  preflightZip,
  type ZipSourceIdentity,
} from "./zip-preflight.js";

const HTML_CONTENT_TYPE = "text/html; charset=utf-8";
const ZIP_CONTENT_TYPE = "application/zip";
const DIRECTORY_UPLOAD_FILENAME = "artifact.zip";

export interface PreparedArtifact {
  readonly file: File;
  readonly sourceFilename: string;
  dispose(): Promise<void>;
}

export type ArtifactPreparerOptions = {
  fileFactory?: ArtifactFileFactory;
  tempParent?: string;
  directoryHooks?: DirectoryZipHooks;
  beforeDirectFileOpen?(): Promise<void> | void;
  afterDirectFileVerified?(): Promise<void> | void;
  openFile?: OpenVerifiedArtifactHandle;
  useNoFollow?: boolean;
};

export interface ArtifactPreparer {
  prepare(sourcePath: string, signal: AbortSignal): Promise<PreparedArtifact>;
}

export class NodeArtifactPreparer implements ArtifactPreparer {
  readonly #fileFactory: ArtifactFileFactory;
  readonly #tempParent: string | undefined;
  readonly #directoryHooks: DirectoryZipHooks | undefined;
  readonly #beforeDirectFileOpen: (() => Promise<void> | void) | undefined;
  readonly #afterDirectFileVerified: (() => Promise<void> | void) | undefined;
  readonly #openFile: OpenVerifiedArtifactHandle;
  readonly #useNoFollow: boolean;

  constructor(options: ArtifactPreparerOptions = {}) {
    this.#fileFactory = options.fileFactory ?? new NodeArtifactFileFactory();
    this.#tempParent = options.tempParent;
    this.#directoryHooks = options.directoryHooks;
    this.#beforeDirectFileOpen = options.beforeDirectFileOpen;
    this.#afterDirectFileVerified = options.afterDirectFileVerified;
    this.#openFile = options.openFile ?? openVerifiedArtifactHandle;
    this.#useNoFollow =
      options.useNoFollow ??
      (process.platform !== "win32" &&
        typeof fsConstants.O_NOFOLLOW === "number");
  }

  async prepare(
    sourcePath: string,
    signal: AbortSignal,
  ): Promise<PreparedArtifact> {
    throwIfAborted(signal);
    const input = await inspectInput(sourcePath);
    if (input.kind === "directory") {
      return this.#prepareDirectory(sourcePath, signal);
    }

    const extension = path.extname(sourcePath).toLowerCase();
    if (extension === ".html") {
      await this.#beforeDirectFileOpen?.();
      throwIfAborted(signal);
      return this.#prepareFile(
        sourcePath,
        path.basename(sourcePath),
        HTML_CONTENT_TYPE,
        signal,
      );
    }
    if (extension === ".zip") {
      const preflightIdentity = await preflightZip(sourcePath, signal);
      await this.#beforeDirectFileOpen?.();
      throwIfAborted(signal);
      return this.#prepareFile(
        sourcePath,
        path.basename(sourcePath),
        ZIP_CONTENT_TYPE,
        signal,
        preflightIdentity,
      );
    }
    throw artifactInputError(
      "UNSUPPORTED_ARTIFACT_TYPE",
      "The artifact must be an HTML file, a ZIP archive, or a directory.",
      sourcePath,
    );
  }

  async #prepareDirectory(
    sourcePath: string,
    signal: AbortSignal,
  ): Promise<PreparedArtifact> {
    let directoryZip: DirectoryZipResult | null = null;
    try {
      directoryZip = await createDirectoryZip(sourcePath, {
        signal,
        ...(this.#tempParent === undefined
          ? {}
          : { tempParent: this.#tempParent }),
        ...(this.#directoryHooks === undefined
          ? {}
          : { hooks: this.#directoryHooks }),
      });
      const preflightIdentity = await preflightZip(
        directoryZip.archivePath,
        signal,
      );
      const prepared = await this.#prepareFile(
        directoryZip.archivePath,
        DIRECTORY_UPLOAD_FILENAME,
        ZIP_CONTENT_TYPE,
        signal,
        preflightIdentity,
      );
      let disposed = false;
      return {
        file: prepared.file,
        sourceFilename: DIRECTORY_UPLOAD_FILENAME,
        async dispose() {
          if (disposed) {
            return;
          }
          disposed = true;
          await disposeAll([prepared.dispose, directoryZip?.dispose]);
        },
      };
    } catch (error: unknown) {
      await directoryZip?.dispose();
      if (
        (error instanceof CliError && error.code !== "INPUT_NOT_READABLE") ||
        isAbortError(error)
      ) {
        throw error;
      }
      throw artifactInputError(
        "ARTIFACT_PREPARATION_FAILED",
        "The artifact directory could not be opened for upload.",
        sourcePath,
        error,
      );
    }
  }

  async #prepareFile(
    sourcePath: string,
    sourceFilename: string,
    contentType: string,
    signal: AbortSignal,
    expectedIdentity?: ZipSourceIdentity,
  ): Promise<PreparedArtifact> {
    const before = await inspectInput(sourcePath);
    if (before.kind !== "file") {
      throw artifactInputError(
        "REGULAR_FILE_REQUIRED",
        "The artifact must be a regular file.",
        sourcePath,
      );
    }
    if (
      expectedIdentity !== undefined &&
      !matchesZipSourceIdentity(expectedIdentity, before)
    ) {
      throw artifactInputError(
        "SOURCE_CHANGED",
        "The artifact changed after its ZIP metadata was checked.",
        sourcePath,
      );
    }
    let managedHandle: ManagedArtifactHandle | null = null;
    let blobLease: Awaited<
      ReturnType<ArtifactFileFactory["openVerified"]>
    > | null = null;
    try {
      const flags = this.#useNoFollow
        ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
        : fsConstants.O_RDONLY;
      managedHandle = manageArtifactHandle(
        await this.#openFile(sourcePath, flags),
      );
      const openedStats = await managedHandle.handle.stat({ bigint: true });
      if (!openedStats.isFile() || !sameStatsIdentity(before, openedStats)) {
        throw artifactInputError(
          "SOURCE_CHANGED",
          "The artifact changed before it could be opened.",
          sourcePath,
        );
      }
      await this.#afterDirectFileVerified?.();
      throwIfAborted(signal);
      blobLease = await this.#fileFactory.openVerified(
        managedHandle.handle,
        contentType,
        signal,
      );
      const finalStats = await managedHandle.handle.stat({ bigint: true });
      if (!finalStats.isFile() || !sameStatsIdentity(before, finalStats)) {
        throw artifactInputError(
          "SOURCE_CHANGED",
          "The artifact changed while it was being prepared.",
          sourcePath,
        );
      }
    } catch (error: unknown) {
      await disposeAll([blobLease?.dispose, managedHandle?.closeOnce]);
      if (error instanceof CliError || isAbortError(error)) {
        throw error;
      }
      throw artifactInputError(
        "INPUT_NOT_READABLE",
        "The artifact file could not be opened for reading.",
        sourcePath,
        error,
      );
    }
    let file: File;
    try {
      throwIfAborted(signal);
      file = createArtifactFile(blobLease.blob, sourceFilename, contentType);
    } catch (error: unknown) {
      await disposeAll([blobLease.dispose, managedHandle.closeOnce]);
      throw error;
    }
    let disposed = false;
    return {
      file,
      sourceFilename,
      async dispose() {
        if (disposed) {
          return;
        }
        disposed = true;
        await disposeAll([blobLease.dispose, managedHandle.closeOnce]);
      },
    };
  }
}

type InspectedInput = {
  kind: "directory" | "file";
  device: bigint;
  inode: bigint;
  size: bigint;
  modifiedNanoseconds: bigint;
};

async function inspectInput(sourcePath: string): Promise<InspectedInput> {
  let stats;
  try {
    stats = await lstat(sourcePath, { bigint: true });
  } catch (error: unknown) {
    throw artifactInputError(
      "INPUT_NOT_READABLE",
      "The artifact path could not be read.",
      sourcePath,
      error,
    );
  }
  const kind = stats.isFile()
    ? "file"
    : stats.isDirectory()
      ? "directory"
      : null;
  if (kind === null) {
    throw artifactInputError(
      "REGULAR_INPUT_REQUIRED",
      "The artifact path must be a regular file or directory.",
      sourcePath,
    );
  }
  return {
    kind,
    device: stats.dev,
    inode: stats.ino,
    size: stats.size,
    modifiedNanoseconds: stats.mtimeNs,
  };
}

function sameStatsIdentity(
  expected: InspectedInput,
  actual: BigIntStats,
): boolean {
  return (
    expected.device === actual.dev &&
    expected.inode === actual.ino &&
    expected.size === actual.size &&
    expected.modifiedNanoseconds === actual.mtimeNs
  );
}

async function disposeAll(
  disposers: ReadonlyArray<(() => Promise<void>) | undefined>,
): Promise<void> {
  const failures: unknown[] = [];
  for (const dispose of disposers) {
    if (dispose === undefined) {
      continue;
    }
    try {
      await dispose();
    } catch (error: unknown) {
      failures.push(error);
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, "Artifact cleanup failed");
  }
}

export function artifactPreparationError(error: unknown): CliError {
  if (error instanceof CliError) {
    return error;
  }
  return new CliError(
    1,
    "ARTIFACT_PREPARATION_FAILED",
    "The artifact could not be prepared.",
    {},
    { cause: error },
  );
}
