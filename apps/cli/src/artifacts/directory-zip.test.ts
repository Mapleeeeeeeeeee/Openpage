import { createHash, randomBytes } from "node:crypto";
import {
  constants as fsConstants,
  type BigIntStats,
  type ReadStream,
} from "node:fs";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { afterEach, describe, expect, it } from "vitest";
import { openPromise } from "yauzl";

import { CliError } from "../cli-error.js";
import { createDirectoryZip } from "./directory-zip.js";
import type {
  OpenVerifiedArtifactHandle,
  VerifiedArtifactHandle,
} from "./verified-file-handle.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { force: true, recursive: true });
    }),
  );
});

describe("directory ZIP creation", () => {
  it("produces deterministic sorted NFC entries without empty directories", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "source");
    await mkdir(path.join(source, "empty"), { recursive: true });
    await mkdir(path.join(source, "assets"), { recursive: true });
    await writeFile(path.join(source, "z.txt"), "last");
    await writeFile(path.join(source, "cafe\u0301.txt"), "unicode");
    await writeFile(path.join(source, "assets", "app.js"), "app");
    await writeFile(path.join(source, "index.html"), "<h1>home</h1>");
    const opened: RecordingHandle[] = [];
    const flags: number[] = [];

    const first = await createDirectoryZip(source, {
      signal: new AbortController().signal,
      tempParent: root,
      openFile: recordingOpen(opened, flags),
    });
    const second = await createDirectoryZip(source, {
      signal: new AbortController().signal,
      tempParent: root,
    });
    try {
      const [firstBytes, secondBytes] = await Promise.all([
        readFile(first.archivePath),
        readFile(second.archivePath),
      ]);
      expect(createHash("sha256").update(firstBytes).digest("hex")).toBe(
        createHash("sha256").update(secondBytes).digest("hex"),
      );
      expect(await zipEntryNames(first.archivePath)).toEqual([
        "assets/app.js",
        "caf\u00e9.txt",
        "index.html",
        "z.txt",
      ]);
      const metadata = await zipEntryMetadata(first.archivePath);
      expect(metadata).toEqual([
        {
          name: "assets/app.js",
          compressionMethod: 8,
          mode: 0o100644,
          year: 1980,
        },
        {
          name: "caf\u00e9.txt",
          compressionMethod: 8,
          mode: 0o100644,
          year: 1980,
        },
        {
          name: "index.html",
          compressionMethod: 8,
          mode: 0o100644,
          year: 1980,
        },
        { name: "z.txt", compressionMethod: 8, mode: 0o100644, year: 1980 },
      ]);

      const directoryMode =
        (await lstat(path.dirname(first.archivePath))).mode & 0o777;
      const fileMode = (await lstat(first.archivePath)).mode & 0o777;
      expect(directoryMode).toBe(0o700);
      expect(fileMode).toBe(0o600);
      expect(opened).toHaveLength(4);
      expect(opened.map((handle) => handle.closeCalls)).toEqual([1, 1, 1, 1]);
      if (supportsNoFollow()) {
        expect(
          flags.every(
            (openFlags) =>
              (openFlags & fsConstants.O_NOFOLLOW) === fsConstants.O_NOFOLLOW,
          ),
        ).toBe(true);
      } else {
        expect(
          flags.every((openFlags) => openFlags === fsConstants.O_RDONLY),
        ).toBe(true);
      }
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });

  it.each([
    [
      "missing root index",
      async (source: string) => writeFile(path.join(source, "page.html"), "x"),
      "ROOT_INDEX_REQUIRED",
    ],
    [
      "dotfile",
      async (source: string) =>
        writeFile(path.join(source, ".secret.txt"), "x"),
      "INVALID_ARTIFACT_STRUCTURE",
    ],
    [
      "unsupported extension",
      async (source: string) =>
        writeFile(path.join(source, "payload.exe"), "x"),
      "INVALID_ARTIFACT_STRUCTURE",
    ],
  ] as const)(
    "rejects %s and leaves no temporary directory",
    async (_name, arrange, code) => {
      const root = await fixtureRoot();
      const source = path.join(root, "source");
      await mkdir(source);
      await arrange(source);
      if (code !== "ROOT_INDEX_REQUIRED") {
        await writeFile(path.join(source, "index.html"), "home");
      }

      await expectCliCode(
        createDirectoryZip(source, {
          signal: new AbortController().signal,
          tempParent: root,
        }),
        code,
      );
      expect(
        (await readdir(root)).filter((name) =>
          name.startsWith("openpage-artifact-"),
        ),
      ).toEqual([]);
    },
  );

  it("rejects symlinks without reading their target", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "source");
    const outside = path.join(root, "outside.txt");
    await mkdir(source);
    await writeFile(path.join(source, "index.html"), "home");
    await writeFile(outside, "sentinel");
    await symlink(outside, path.join(source, "linked.txt"));

    await expectCliCode(
      createDirectoryZip(source, {
        signal: new AbortController().signal,
        tempParent: root,
      }),
      "INVALID_ARTIFACT_STRUCTURE",
    );
  });

  it.each(["symlink", "regular replacement"] as const)(
    "rejects a %s swapped in between scan and lazy open",
    async (replacementKind) => {
      const root = await fixtureRoot();
      const source = path.join(root, "source");
      const asset = path.join(source, "asset.txt");
      const outside = path.join(root, "outside.txt");
      await mkdir(source);
      await writeFile(path.join(source, "index.html"), "home");
      await writeFile(asset, "original");
      await writeFile(outside, "sentinel");
      let changed = false;

      await expectCliCode(
        createDirectoryZip(source, {
          signal: new AbortController().signal,
          tempParent: root,
          hooks: {
            async beforeFileOpen(archivePath) {
              if (archivePath !== "asset.txt" || changed) {
                return;
              }
              changed = true;
              await rm(asset);
              if (replacementKind === "symlink") {
                await symlink(outside, asset);
              } else {
                const replacement = path.join(source, "replacement.txt");
                await writeFile(replacement, "sentinel");
                await rename(replacement, asset);
              }
            },
          },
        }),
        "SOURCE_CHANGED",
      );
      expect(
        (await readdir(root)).filter((name) =>
          name.startsWith("openpage-artifact-"),
        ),
      ).toEqual([]);
    },
  );

  it("rejects additions found by the post-write rescan", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "source");
    await mkdir(source);
    await writeFile(path.join(source, "index.html"), "home");

    await expectCliCode(
      createDirectoryZip(source, {
        signal: new AbortController().signal,
        tempParent: root,
        hooks: {
          async afterArchiveWritten() {
            await writeFile(path.join(source, "late.txt"), "late");
          },
        },
      }),
      "SOURCE_CHANGED",
    );
  });

  it.each([
    [
      "removed source root",
      async (source: string) => rm(source, { recursive: true }),
    ],
    [
      "source root replaced by a file",
      async (source: string) => {
        await rm(source, { recursive: true });
        await writeFile(source, "replacement");
      },
    ],
    [
      "removed root index",
      async (source: string) => rm(path.join(source, "index.html")),
    ],
    [
      "late symlink",
      async (source: string, root: string) => {
        const outside = path.join(root, "outside.txt");
        await writeFile(outside, "outside");
        await symlink(outside, path.join(source, "late.txt"));
      },
    ],
    [
      "late dotfile",
      async (source: string) =>
        writeFile(path.join(source, ".late.txt"), "late"),
    ],
  ] as const)(
    "reports SOURCE_CHANGED when rescan sees a %s",
    async (_name, mutate) => {
      const root = await fixtureRoot();
      const source = await minimalSource(root);
      await expectCliCode(
        createDirectoryZip(source, {
          signal: new AbortController().signal,
          tempParent: root,
          hooks: {
            async afterArchiveWritten() {
              await mutate(source, root);
            },
          },
        }),
        "SOURCE_CHANGED",
      );
    },
  );

  it("requires the supplied root to remain a directory", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "source.html");
    await writeFile(source, "home");
    await expectCliCode(
      createDirectoryZip(source, {
        signal: new AbortController().signal,
        tempParent: root,
      }),
      "DIRECTORY_REQUIRED",
    );
  });

  it("reports an unreadable missing source before creating temporary state", async () => {
    const root = await fixtureRoot();
    await expectCliCode(
      createDirectoryZip(path.join(root, "missing"), {
        signal: new AbortController().signal,
        tempParent: root,
      }),
      "INPUT_NOT_READABLE",
    );
    expect(
      (await readdir(root)).filter((name) =>
        name.startsWith("openpage-artifact-"),
      ),
    ).toEqual([]);
  });

  it("uses the verified descriptor in the identity fallback", async () => {
    const root = await fixtureRoot();
    const source = await minimalSource(root);
    const opened: RecordingHandle[] = [];
    let stableIdentityChecks = 0;
    const result = await createDirectoryZip(source, {
      signal: new AbortController().signal,
      tempParent: root,
      safeOpenStrategy: "identity-fallback",
      openFile: recordingOpen(opened),
      identityIsStable(snapshot) {
        stableIdentityChecks += 1;
        return snapshot.device !== 0n && snapshot.inode !== 0n;
      },
    });
    try {
      expect(await zipEntryNames(result.archivePath)).toEqual(["index.html"]);
      expect(stableIdentityChecks).toBe(1);
      expect(opened.map((handle) => handle.closeCalls)).toEqual([1]);
    } finally {
      await result.dispose();
    }
  });

  it.each(["symlink", "regular replacement"] as const)(
    "archives verified bytes when the path is temporarily replaced by a same-size %s",
    async (replacementKind) => {
      const root = await fixtureRoot();
      const source = await minimalSource(root);
      const asset = path.join(source, "asset.txt");
      const backup = path.join(root, "verified-asset.txt");
      const outside = path.join(root, "replacement.txt");
      await writeFile(asset, "ORIGINAL");
      await writeFile(outside, "REPLACED");
      const opened: RecordingHandle[] = [];
      let pathWasReplaced = false;

      const result = await createDirectoryZip(source, {
        signal: new AbortController().signal,
        tempParent: root,
        safeOpenStrategy: "identity-fallback",
        openFile: recordingOpen(opened),
        hooks: {
          async afterFileVerified(archivePath) {
            if (archivePath !== "asset.txt") {
              return;
            }
            // Regression barrier: this is after fd fstat/lstat validation. A
            // new path-based stream would archive REPLACED instead.
            await rename(asset, backup);
            if (replacementKind === "symlink") {
              await symlink(outside, asset);
            } else {
              await writeFile(asset, "REPLACED");
            }
            pathWasReplaced = true;
          },
          async afterArchiveWritten() {
            if (!pathWasReplaced) {
              return;
            }
            await rm(asset);
            await rename(backup, asset);
          },
        },
      });
      try {
        expect(await readZipEntry(result.archivePath, "asset.txt")).toBe(
          "ORIGINAL",
        );
        expect(opened.map((handle) => handle.closeCalls)).toEqual([1, 1]);
      } finally {
        await result.dispose();
      }
      expect(await temporaryNames(root)).toEqual([]);
    },
  );

  it("fails closed when fallback identity is unavailable", async () => {
    const root = await fixtureRoot();
    const source = await minimalSource(root);
    await expectCliCode(
      createDirectoryZip(source, {
        signal: new AbortController().signal,
        tempParent: root,
        safeOpenStrategy: "identity-fallback",
        identityIsStable: () => false,
      }),
      "SAFE_OPEN_UNAVAILABLE",
    );
  });

  it("cleans up after abort and destination stream errors", async () => {
    const root = await fixtureRoot();
    const source = await minimalSource(root);
    const controller = new AbortController();
    const abortPromise = createDirectoryZip(source, {
      signal: controller.signal,
      tempParent: root,
      hooks: {
        afterInitialScan() {
          controller.abort(new DOMException("stop", "AbortError"));
        },
      },
    });
    await expect(abortPromise).rejects.toMatchObject({ name: "AbortError" });

    const lateController = new AbortController();
    await expect(
      createDirectoryZip(source, {
        signal: lateController.signal,
        tempParent: root,
        hooks: {
          afterArchiveWritten() {
            lateController.abort(new DOMException("stop", "AbortError"));
          },
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    const writerError = new Error("destination failed");
    await expect(
      createDirectoryZip(source, {
        signal: new AbortController().signal,
        tempParent: root,
        destinationStreamFactory: () =>
          new Writable({
            write(_chunk, _encoding, callback) {
              callback(writerError);
            },
          }),
      }),
    ).rejects.toMatchObject({
      code: "ARTIFACT_PREPARATION_FAILED",
    });
    expect(
      (await readdir(root)).filter((name) =>
        name.startsWith("openpage-artifact-"),
      ),
    ).toEqual([]);
  });

  it("cleans temporary state when a verified source stream becomes shorter", async () => {
    const root = await fixtureRoot();
    const source = await minimalSource(root);
    const opened: RecordingHandle[] = [];
    let changed = false;
    await expect(
      createDirectoryZip(source, {
        signal: new AbortController().signal,
        tempParent: root,
        openFile: recordingOpen(opened),
        hooks: {
          async afterFileVerified(archivePath) {
            if (archivePath === "index.html" && !changed) {
              changed = true;
              await writeFile(path.join(source, "index.html"), "x");
            }
          },
        },
      }),
    ).rejects.toMatchObject({ code: "ARTIFACT_PREPARATION_FAILED" });
    expect(
      (await readdir(root)).filter((name) =>
        name.startsWith("openpage-artifact-"),
      ),
    ).toEqual([]);
    expect(opened.map((handle) => handle.closeCalls)).toEqual([1]);
  });

  it("closes a verified descriptor exactly once when cancellation wins", async () => {
    const root = await fixtureRoot();
    const source = await minimalSource(root);
    const opened: RecordingHandle[] = [];
    const controller = new AbortController();
    await expect(
      createDirectoryZip(source, {
        signal: controller.signal,
        tempParent: root,
        openFile: recordingOpen(opened),
        hooks: {
          afterFileVerified() {
            controller.abort(new DOMException("stop", "AbortError"));
          },
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(opened.map((handle) => handle.closeCalls)).toEqual([1]);
    expect(await temporaryNames(root)).toEqual([]);
  });

  it("closes a source descriptor exactly once when the ZIP destination fails", async () => {
    const root = await fixtureRoot();
    const source = await minimalSource(root);
    await writeFile(path.join(source, "index.html"), randomBytes(4_096));
    const opened: RecordingHandle[] = [];
    let writtenBytes = 0;
    await expect(
      createDirectoryZip(source, {
        signal: new AbortController().signal,
        tempParent: root,
        openFile: recordingOpen(opened),
        destinationStreamFactory: () =>
          new Writable({
            write(chunk: Buffer, _encoding, callback) {
              writtenBytes += chunk.length;
              callback(
                writtenBytes > 256 ? new Error("destination failed") : null,
              );
            },
          }),
      }),
    ).rejects.toMatchObject({ code: "ARTIFACT_PREPARATION_FAILED" });
    expect(opened).toHaveLength(1);
    expect(opened.map((handle) => handle.closeCalls)).toEqual([1]);
    expect(await temporaryNames(root)).toEqual([]);
  });

  it("cleans temporary state when secure open fails before acquiring a descriptor", async () => {
    const root = await fixtureRoot();
    const source = await minimalSource(root);
    let attempts = 0;
    await expectCliCode(
      createDirectoryZip(source, {
        signal: new AbortController().signal,
        tempParent: root,
        openFile: async () => {
          attempts += 1;
          throw new Error("open failed");
        },
      }),
      "SOURCE_CHANGED",
    );
    expect(attempts).toBe(1);
    expect(await temporaryNames(root)).toEqual([]);
  });

  it("disposes the owned temporary directory exactly once", async () => {
    const root = await fixtureRoot();
    const source = await minimalSource(root);
    const result = await createDirectoryZip(source, {
      signal: new AbortController().signal,
      tempParent: root,
    });
    const tempDirectory = path.dirname(result.archivePath);
    await result.dispose();
    await result.dispose();
    await expect(access(tempDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "directory-zip-test-"));
  roots.push(root);
  return root;
}

async function minimalSource(root: string): Promise<string> {
  const source = path.join(root, "source");
  await mkdir(source);
  await writeFile(path.join(source, "index.html"), "home");
  return source;
}

async function zipEntryNames(archivePath: string): Promise<string[]> {
  const zip = await openPromise(archivePath, { strictFileNames: true });
  const names: string[] = [];
  try {
    for await (const entry of zip.eachEntry()) {
      names.push(entry.fileName);
    }
  } finally {
    zip.close();
  }
  return names;
}

async function zipEntryMetadata(archivePath: string): Promise<
  Array<{
    name: string;
    compressionMethod: number;
    mode: number;
    year: number;
  }>
> {
  const zip = await openPromise(archivePath, { strictFileNames: true });
  const metadata: Array<{
    name: string;
    compressionMethod: number;
    mode: number;
    year: number;
  }> = [];
  try {
    for await (const entry of zip.eachEntry()) {
      metadata.push({
        name: entry.fileName,
        compressionMethod: entry.compressionMethod,
        mode: entry.externalFileAttributes >>> 16,
        year: entry.getLastModDate({ forceDosFormat: true }).getFullYear(),
      });
    }
  } finally {
    zip.close();
  }
  return metadata;
}

async function readZipEntry(
  archivePath: string,
  expectedName: string,
): Promise<string> {
  const zip = await openPromise(archivePath, {
    autoClose: false,
    strictFileNames: true,
  });
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName !== expectedName) {
        continue;
      }
      const stream = await zip.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks).toString("utf8");
    }
    throw new Error(`Missing ZIP entry: ${expectedName}`);
  } finally {
    zip.close();
  }
}

async function expectCliCode(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected ${code}`);
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).code).toBe(code);
  }
}

async function temporaryNames(root: string): Promise<string[]> {
  return (await readdir(root)).filter((name) =>
    name.startsWith("openpage-artifact-"),
  );
}

class RecordingHandle implements VerifiedArtifactHandle {
  closeCalls = 0;
  readonly #handle: Awaited<ReturnType<typeof open>>;

  constructor(handle: Awaited<ReturnType<typeof open>>) {
    this.#handle = handle;
  }

  get fd(): number {
    return this.#handle.fd;
  }

  stat(options: { bigint: true }): Promise<BigIntStats> {
    return this.#handle.stat(options);
  }

  createReadStream(options: {
    autoClose?: boolean;
    signal?: AbortSignal;
    start?: number;
  }): ReadStream {
    return this.#handle.createReadStream(options);
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    await this.#handle.close();
  }
}

function recordingOpen(
  opened: RecordingHandle[],
  flags?: number[],
): OpenVerifiedArtifactHandle {
  return async (filePath, openFlags) => {
    flags?.push(openFlags);
    const handle = new RecordingHandle(await open(filePath, openFlags));
    opened.push(handle);
    return handle;
  };
}

function supportsNoFollow(): boolean {
  return (
    process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
  );
}
