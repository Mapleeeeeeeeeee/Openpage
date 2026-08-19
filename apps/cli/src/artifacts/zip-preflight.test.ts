import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { openPromise } from "yauzl";

import { CliError } from "../cli-error.js";
import { preflightZip } from "./zip-preflight.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { force: true, recursive: true });
    }),
  );
});

describe("ZIP metadata preflight", () => {
  it("accepts root HTML and supported nested files", async () => {
    const archive = await writeArchive([
      { name: "index.html", content: "home" },
      { name: "assets/app.js", content: "app" },
      { name: "assets/photo.png", content: "png" },
    ]);
    const identity = await preflightZip(archive, new AbortController().signal);
    expect(identity.size).toBeGreaterThan(0n);
  });

  it("closes the central-directory reader once without opening entry data", async () => {
    const archive = await writeArchive([
      { name: "index.html", content: "home" },
    ]);
    let closeCalls = 0;
    let dataReadCalls = 0;
    const identity = await preflightZip(archive, new AbortController().signal, {
      openArchive: async (archivePath, options) => {
        const zip = await openPromise(archivePath, options);
        const originalClose = zip.close.bind(zip);
        zip.close = () => {
          closeCalls += 1;
          originalClose();
        };
        zip.openReadStreamPromise = async () => {
          dataReadCalls += 1;
          throw new Error("entry data must not be opened");
        };
        return zip;
      },
    });
    expect(identity.size).toBeGreaterThan(0n);
    expect(closeCalls).toBe(1);
    expect(dataReadCalls).toBe(0);
  });

  it("accepts metadata beyond server numeric defaults without reading entry bodies", async () => {
    const entries: ZipEntryFixture[] = [
      {
        name: "index.html",
        compressionMethod: 8,
        declaredUncompressedSize: 30 * 1_024 * 1_024,
      },
    ];
    for (let index = 0; index < 1_005; index += 1) {
      entries.push({ name: `assets/${index}.txt` });
    }
    const archive = await writeArchive(entries);
    let dataReadCalls = 0;
    await preflightZip(archive, new AbortController().signal, {
      openArchive: async (archivePath, options) => {
        const zip = await openPromise(archivePath, options);
        zip.openReadStreamPromise = async () => {
          dataReadCalls += 1;
          throw new Error("entry data must not be opened");
        };
        return zip;
      },
    });
    expect(dataReadCalls).toBe(0);
  });

  it.each([
    [
      "missing root index",
      [{ name: "nested/index.html" }],
      "ROOT_INDEX_REQUIRED",
    ],
    [
      "parent traversal",
      [{ name: "index.html" }, { name: "../secret.txt" }],
      "INVALID_ZIP",
    ],
    [
      "dotfile",
      [{ name: "index.html" }, { name: ".env" }],
      "INVALID_ARTIFACT_STRUCTURE",
    ],
    [
      "unsupported extension",
      [{ name: "index.html" }, { name: "payload.exe" }],
      "INVALID_ARTIFACT_STRUCTURE",
    ],
    [
      "case collision",
      [{ name: "index.html" }, { name: "INDEX.HTML" }],
      "INVALID_ARTIFACT_STRUCTURE",
    ],
    [
      "NFC collision",
      [
        { name: "index.html" },
        { name: "caf\u00e9.txt" },
        { name: "cafe\u0301.txt" },
      ],
      "INVALID_ARTIFACT_STRUCTURE",
    ],
    [
      "file-child collision",
      [
        { name: "index.html" },
        { name: "assets", content: "file" },
        { name: "assets/app.js" },
      ],
      "INVALID_ARTIFACT_STRUCTURE",
    ],
    [
      "symlink metadata",
      [{ name: "index.html" }, { name: "link.txt", mode: 0o120777 }],
      "INVALID_ARTIFACT_STRUCTURE",
    ],
    [
      "encrypted entry",
      [{ name: "index.html", flags: 0x0801 }],
      "INVALID_ARTIFACT_STRUCTURE",
    ],
    [
      "unsupported compression",
      [{ name: "index.html", compressionMethod: 99 }],
      "INVALID_ARTIFACT_STRUCTURE",
    ],
  ] as const)("rejects %s", async (_name, entries, expectedCode) => {
    const archive = await writeArchive(entries);
    await expectCliCode(
      preflightZip(archive, new AbortController().signal),
      expectedCode,
    );
  });

  it("rejects malformed ZIP bytes", async () => {
    const root = await fixtureRoot();
    const archive = path.join(root, "broken.zip");
    await writeFile(archive, "not a zip");
    await expectCliCode(
      preflightZip(archive, new AbortController().signal),
      "INVALID_ZIP",
    );
  });

  it("rejects an archive replaced after its central directory was checked", async () => {
    const archive = await writeArchive([{ name: "index.html" }]);
    await expectCliCode(
      preflightZip(archive, new AbortController().signal, {
        hooks: {
          async afterMetadataRead() {
            await rm(archive);
            await writeFile(
              archive,
              buildZip([{ name: "index.html", content: "new" }]),
            );
          },
        },
      }),
      "SOURCE_CHANGED",
    );
  });

  it("honors cancellation before reading the archive", async () => {
    const archive = await writeArchive([{ name: "index.html" }]);
    const controller = new AbortController();
    controller.abort(new DOMException("stop", "AbortError"));
    await expect(
      preflightZip(archive, controller.signal),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("aborts deterministically during central-directory iteration and closes the reader", async () => {
    const archive = await writeArchive([
      { name: "index.html" },
      { name: "one.txt" },
      { name: "two.txt" },
    ]);
    const controller = new AbortController();
    let closeCalls = 0;
    let seenEntries = 0;
    await expect(
      preflightZip(archive, controller.signal, {
        openArchive: async (archivePath, options) => {
          const zip = await openPromise(archivePath, options);
          const originalClose = zip.close.bind(zip);
          zip.close = () => {
            closeCalls += 1;
            originalClose();
          };
          return zip;
        },
        hooks: {
          afterEntry(entryCount) {
            seenEntries = entryCount;
            if (entryCount === 2) {
              controller.abort(new DOMException("stop", "AbortError"));
            }
          },
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(seenEntries).toBe(2);
    expect(closeCalls).toBe(1);
    expect(await readdir(path.dirname(archive))).toEqual(["artifact.zip"]);
  });

  it.each([
    ["missing file", "missing.zip", "INPUT_NOT_READABLE"],
    ["directory", "archive.zip", "REGULAR_FILE_REQUIRED"],
  ] as const)(
    "rejects a %s before opening a ZIP reader",
    async (_name, filename, code) => {
      const root = await fixtureRoot();
      const input = path.join(root, filename);
      if (code === "REGULAR_FILE_REQUIRED") {
        await mkdir(input);
      }
      await expectCliCode(
        preflightZip(input, new AbortController().signal),
        code,
      );
    },
  );
});

type ZipEntryFixture = {
  name: string;
  content?: string;
  mode?: number;
  flags?: number;
  compressionMethod?: number;
  declaredUncompressedSize?: number;
};

async function writeArchive(
  entries: readonly ZipEntryFixture[],
): Promise<string> {
  const root = await fixtureRoot();
  const archive = path.join(root, "artifact.zip");
  await writeFile(archive, buildZip(entries));
  return archive;
}

function buildZip(entries: readonly ZipEntryFixture[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const fixture of entries) {
    const name = Buffer.from(fixture.name, "utf8");
    const content = Buffer.from(fixture.content ?? "", "utf8");
    const flags = fixture.flags ?? 0x0800;
    const compressionMethod = fixture.compressionMethod ?? 0;
    const declaredUncompressedSize =
      fixture.declaredUncompressedSize ?? content.length;
    const storedContent =
      (flags & 0x1) === 0
        ? content
        : Buffer.concat([Buffer.alloc(12), content]);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(compressionMethod, 8);
    local.writeUInt32LE(storedContent.length, 18);
    local.writeUInt32LE(declaredUncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, storedContent);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(compressionMethod, 10);
    central.writeUInt32LE(storedContent.length, 20);
    central.writeUInt32LE(declaredUncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((fixture.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + storedContent.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "zip-preflight-test-"));
  roots.push(root);
  return root;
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
