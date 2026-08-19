import {
  constants as fsConstants,
  createWriteStream,
  type BigIntStats,
  type ReadStream,
} from "node:fs";
import {
  access,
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
import { pipeline } from "node:stream/promises";

import { afterEach, describe, expect, it } from "vitest";
import { ZipFile } from "yazl";

import { CliError } from "../cli-error.js";
import {
  NodeArtifactPreparer,
  artifactPreparationError,
} from "./artifact-preparer.js";
import {
  NodeArtifactFileFactory,
  type ArtifactFileFactory,
} from "./artifact-file.js";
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

describe("artifact preparation", () => {
  it("streams direct HTML from a file-backed Blob and preserves its filename", async () => {
    const root = await fixtureRoot();
    const htmlPath = path.join(root, "report.HTML");
    await writeFile(htmlPath, "<h1>report</h1>");
    const factory = new StreamingOnlyFileFactory("<h1>report</h1>");
    const prepared = await new NodeArtifactPreparer({
      fileFactory: factory,
    }).prepare(htmlPath, new AbortController().signal);

    try {
      expect(prepared.sourceFilename).toBe("report.HTML");
      expect(prepared.file.name).toBe("report.HTML");
      expect(prepared.file.type).toBe("text/html; charset=utf-8");
      expect(await new Response(prepared.file.stream()).text()).toBe(
        "<h1>report</h1>",
      );
      expect(factory.opened).toEqual([
        { contentType: "text/html; charset=utf-8" },
      ]);
    } finally {
      await prepared.dispose();
    }
  });

  it("preflights an existing ZIP and keeps the user's filename", async () => {
    const root = await fixtureRoot();
    const archive = path.join(root, "site.ZIP");
    await createValidZip(archive);
    const prepared = await new NodeArtifactPreparer().prepare(
      archive,
      new AbortController().signal,
    );

    try {
      expect(prepared.sourceFilename).toBe("site.ZIP");
      expect(prepared.file.name).toBe("site.ZIP");
      expect(prepared.file.type).toBe("application/zip");
      expect(prepared.file.size).toBe((await readFile(archive)).length);
    } finally {
      await prepared.dispose();
    }
    await expect(access(archive)).resolves.toBeUndefined();
  });

  it("packages a directory as artifact.zip and owns its temporary lifetime", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "site");
    await mkdir(source);
    await writeFile(path.join(source, "index.html"), "home");
    const prepared = await new NodeArtifactPreparer({
      tempParent: root,
    }).prepare(source, new AbortController().signal);

    expect(prepared.sourceFilename).toBe("artifact.zip");
    expect(prepared.file.name).toBe("artifact.zip");
    expect(prepared.file.type).toBe("application/zip");
    expect(prepared.file.size).toBeGreaterThan(0);
    await expect(tempDirectories(root)).resolves.toHaveLength(1);

    await prepared.dispose();
    await prepared.dispose();
    await expect(tempDirectories(root)).resolves.toEqual([]);
    await expect(access(source)).resolves.toBeUndefined();
  });

  it.each([
    ["missing path", "missing", "INPUT_NOT_READABLE"],
    ["unsupported file", "notes.txt", "UNSUPPORTED_ARTIFACT_TYPE"],
  ] as const)(
    "reports %s before creating an upload",
    async (_name, relativePath, code) => {
      const root = await fixtureRoot();
      const source = path.join(root, relativePath);
      if (relativePath !== "missing") {
        await writeFile(source, "notes");
      }
      await expectCliCode(
        new NodeArtifactPreparer().prepare(
          source,
          new AbortController().signal,
        ),
        code,
      );
    },
  );

  it("rejects a direct symlink even when its target is valid HTML", async () => {
    const root = await fixtureRoot();
    const target = path.join(root, "target.html");
    const link = path.join(root, "link.html");
    await writeFile(target, "home");
    await symlink(target, link);
    await expectCliCode(
      new NodeArtifactPreparer().prepare(link, new AbortController().signal),
      "REGULAR_INPUT_REQUIRED",
    );
  });

  it("rejects a file changed while the file-backed Blob is opened", async () => {
    const root = await fixtureRoot();
    const htmlPath = path.join(root, "index.html");
    await writeFile(htmlPath, "before");
    const factory: ArtifactFileFactory = {
      async openVerified() {
        await writeFile(htmlPath, "different length");
        return { blob: new Blob(["before"]), async dispose() {} };
      },
    };
    await expectCliCode(
      new NodeArtifactPreparer({ fileFactory: factory }).prepare(
        htmlPath,
        new AbortController().signal,
      ),
      "SOURCE_CHANGED",
    );
  });

  it.each(["symlink", "regular replacement"] as const)(
    "keeps streaming verified bytes after the source path becomes a %s",
    async (replacementKind) => {
      const root = await fixtureRoot();
      const htmlPath = path.join(root, "index.html");
      const outside = path.join(root, "outside.html");
      await writeFile(htmlPath, "verified bytes");
      await writeFile(outside, "replacement bytes");
      const opened: RecordingHandle[] = [];
      const flags: number[] = [];
      const prepared = await new NodeArtifactPreparer({
        useNoFollow: supportsNoFollow(),
        openFile: recordingOpen(opened, flags),
        async afterDirectFileVerified() {
          // Regression barrier: the mutation is deliberately after fstat. A
          // path-backed Blob would publish replacement bytes here.
          await rm(htmlPath);
          if (replacementKind === "symlink") {
            await symlink(outside, htmlPath);
          } else {
            await rename(outside, htmlPath);
          }
        },
      }).prepare(htmlPath, new AbortController().signal);

      expect(flags).toHaveLength(1);
      if (supportsNoFollow()) {
        expect(flags[0]! & fsConstants.O_NOFOLLOW).toBe(fsConstants.O_NOFOLLOW);
      } else {
        expect(flags[0]).toBe(fsConstants.O_RDONLY);
      }
      expect(await new Response(prepared.file.stream()).text()).toBe(
        "verified bytes",
      );
      expect(opened.map((handle) => handle.closeCalls)).toEqual([0]);
      await prepared.dispose();
      await prepared.dispose();
      expect(opened.map((handle) => handle.closeCalls)).toEqual([1]);
    },
  );

  it("uses a verified-descriptor copy when descriptor paths are unavailable", async () => {
    const root = await fixtureRoot();
    const htmlPath = path.join(root, "index.html");
    const replacement = path.join(root, "replacement.html");
    await writeFile(htmlPath, "verified bytes");
    await writeFile(replacement, "replacement bytes");
    const opened: RecordingHandle[] = [];
    const prepared = await new NodeArtifactPreparer({
      useNoFollow: false,
      openFile: recordingOpen(opened),
      fileFactory: new NodeArtifactFileFactory({
        descriptorPathForFd: () => null,
        tempParent: root,
      }),
      async afterDirectFileVerified() {
        await rm(htmlPath);
        await rename(replacement, htmlPath);
      },
    }).prepare(htmlPath, new AbortController().signal);

    expect(await new Response(prepared.file.stream()).text()).toBe(
      "verified bytes",
    );
    expect(await temporaryNames(root, "openpage-file-")).toHaveLength(1);
    await prepared.dispose();
    expect(opened.map((handle) => handle.closeCalls)).toEqual([1]);
    expect(await temporaryNames(root, "openpage-file-")).toEqual([]);
  });

  it("keeps native file-change detection active until the upload stream is read", async () => {
    const root = await fixtureRoot();
    const htmlPath = path.join(root, "index.html");
    await writeFile(htmlPath, "before");
    const prepared = await new NodeArtifactPreparer().prepare(
      htmlPath,
      new AbortController().signal,
    );
    try {
      await writeFile(htmlPath, "content changed after preparation");
      await expect(
        new Response(prepared.file.stream()).text(),
      ).rejects.toMatchObject({
        name: "NotReadableError",
      });
    } finally {
      await prepared.dispose();
    }
  });

  it("rejects HTML replaced by a directory after initial classification", async () => {
    const root = await fixtureRoot();
    const htmlPath = path.join(root, "index.html");
    await writeFile(htmlPath, "home");
    await expectCliCode(
      new NodeArtifactPreparer({
        async beforeDirectFileOpen() {
          await rm(htmlPath);
          await mkdir(htmlPath);
        },
      }).prepare(htmlPath, new AbortController().signal),
      "REGULAR_FILE_REQUIRED",
    );
  });

  it("rejects a ZIP replaced after metadata preflight", async () => {
    const root = await fixtureRoot();
    const archive = path.join(root, "site.zip");
    await createValidZip(archive);
    await expectCliCode(
      new NodeArtifactPreparer({
        async beforeDirectFileOpen() {
          await rm(archive);
          await createValidZip(archive, "replacement content");
        },
      }).prepare(archive, new AbortController().signal),
      "SOURCE_CHANGED",
    );
  });

  it("reports a direct file that cannot be opened", async () => {
    const root = await fixtureRoot();
    const htmlPath = path.join(root, "index.html");
    await writeFile(htmlPath, "home");
    const opened: RecordingHandle[] = [];
    await expectCliCode(
      new NodeArtifactPreparer({
        openFile: recordingOpen(opened),
        fileFactory: {
          async openVerified() {
            throw new Error("permission denied");
          },
        },
      }).prepare(htmlPath, new AbortController().signal),
      "INPUT_NOT_READABLE",
    );
    expect(opened.map((handle) => handle.closeCalls)).toEqual([1]);
  });

  it("closes a verified direct descriptor exactly once on abort", async () => {
    const root = await fixtureRoot();
    const htmlPath = path.join(root, "index.html");
    await writeFile(htmlPath, "home");
    const opened: RecordingHandle[] = [];
    const controller = new AbortController();
    await expect(
      new NodeArtifactPreparer({
        openFile: recordingOpen(opened),
        afterDirectFileVerified() {
          controller.abort(new DOMException("stop", "AbortError"));
        },
      }).prepare(htmlPath, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(opened.map((handle) => handle.closeCalls)).toEqual([1]);
  });

  it("reports a secure-open failure without creating a Blob lease", async () => {
    const root = await fixtureRoot();
    const htmlPath = path.join(root, "index.html");
    await writeFile(htmlPath, "home");
    let factoryCalls = 0;
    await expectCliCode(
      new NodeArtifactPreparer({
        openFile: async () => {
          throw new Error("open failed");
        },
        fileFactory: {
          async openVerified() {
            factoryCalls += 1;
            return { blob: new Blob(), async dispose() {} };
          },
        },
      }).prepare(htmlPath, new AbortController().signal),
      "INPUT_NOT_READABLE",
    );
    expect(factoryCalls).toBe(0);
  });

  it("uses default temporary storage and forwards directory hooks", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "site");
    await mkdir(source);
    await writeFile(path.join(source, "index.html"), "home");
    let hookRan = false;
    const prepared = await new NodeArtifactPreparer({
      directoryHooks: {
        afterInitialScan() {
          hookRan = true;
        },
      },
    }).prepare(source, new AbortController().signal);
    expect(hookRan).toBe(true);
    await prepared.dispose();
  });

  it("preserves a directory validation error after cleaning temporary state", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "site");
    await mkdir(source);
    await writeFile(path.join(source, "page.html"), "home");
    await expectCliCode(
      new NodeArtifactPreparer({ tempParent: root }).prepare(
        source,
        new AbortController().signal,
      ),
      "ROOT_INDEX_REQUIRED",
    );
    await expect(tempDirectories(root)).resolves.toEqual([]);
  });

  it("cleans a directory ZIP when Blob creation fails", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "site");
    await mkdir(source);
    await writeFile(path.join(source, "index.html"), "home");
    const factory: ArtifactFileFactory = {
      async openVerified() {
        throw new Error("open failed");
      },
    };
    await expect(
      new NodeArtifactPreparer({
        fileFactory: factory,
        tempParent: root,
      }).prepare(source, new AbortController().signal),
    ).rejects.toMatchObject({ code: "ARTIFACT_PREPARATION_FAILED" });
    await expect(tempDirectories(root)).resolves.toEqual([]);
  });

  it("preserves typed errors and normalizes unexpected preparation failures", () => {
    const typed = new CliError(2, "KNOWN", "known");
    expect(artifactPreparationError(typed)).toBe(typed);
    expect(artifactPreparationError(new Error("unexpected"))).toMatchObject({
      code: "ARTIFACT_PREPARATION_FAILED",
      exitCode: 1,
    });
  });
});

class StreamingOnlyFileFactory implements ArtifactFileFactory {
  readonly opened: Array<{ contentType: string }> = [];
  readonly #content: string;

  constructor(content: string) {
    this.#content = content;
  }

  async openVerified(
    _handle: unknown,
    contentType: string,
  ): Promise<{ blob: Blob; dispose(): Promise<void> }> {
    this.opened.push({ contentType });
    return {
      blob: new ThrowingArrayBufferBlob([this.#content], { type: contentType }),
      async dispose() {},
    };
  }
}

class ThrowingArrayBufferBlob extends Blob {
  override arrayBuffer(): Promise<ArrayBuffer> {
    throw new Error("arrayBuffer must not be called");
  }
}

async function createValidZip(
  destination: string,
  content = "home",
): Promise<void> {
  const zip = new ZipFile();
  zip.addBuffer(Buffer.from(content), "index.html", {
    mtime: new Date(1980, 0, 1),
    mode: 0o100644,
    forceDosTimestamp: true,
  });
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(destination));
}

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "artifact-preparer-test-"));
  roots.push(root);
  return root;
}

async function tempDirectories(root: string): Promise<string[]> {
  return temporaryNames(root, "openpage-artifact-");
}

async function temporaryNames(root: string, prefix: string): Promise<string[]> {
  return (await readdir(root)).filter((name) => name.startsWith(prefix));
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
