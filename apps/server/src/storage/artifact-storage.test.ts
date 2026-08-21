import { deflateRawSync } from "node:zlib";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import {
  ArtifactStorageError,
  deploymentStorageKey,
  FilesystemArtifactStorage,
  type PreparedDeployment,
} from "./artifact-storage.js";
import { FilesystemArtifactReader } from "./artifact-reader.js";
import { DEFAULT_UPLOAD_POLICY, type UploadPolicy } from "./upload-policy.js";
import { extractZip } from "./zip-extractor.js";
import { ApplicationMetrics } from "../observability/metrics.js";
import { ObservedArtifactStorage } from "./observed-artifact-storage.js";

type ZipEntryFixture = {
  name: string;
  content?: Buffer | string;
  compressionMethod?: number;
  encrypted?: boolean;
  unixMode?: number;
  declaredUncompressedSize?: number;
  platform?: number;
};

const SITE_ID = "11111111-1111-4111-8111-111111111111";
const DEPLOYMENT_ID = "22222222-2222-4222-8222-222222222222";
const SECOND_DEPLOYMENT_ID = "33333333-3333-4333-8333-333333333333";
const OPERATION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECOND_OPERATION_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function makeDataDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "artifact-storage-"));
  temporaryDirectories.push(directory);
  return directory;
}

function policy(overrides: Partial<UploadPolicy> = {}): UploadPolicy {
  return { ...DEFAULT_UPLOAD_POLICY, ...overrides };
}

function crc32(input: Buffer): number {
  let crc = 0xffff_ffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb8_8320 : 0);
    }
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function createZip(entries: ZipEntryFixture[]): Buffer {
  const localRecords: Buffer[] = [];
  const centralRecords: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const filename = Buffer.from(entry.name, "utf8");
    const uncompressed = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content ?? "", "utf8");
    const compressionMethod = entry.compressionMethod ?? 0;
    const compressed =
      compressionMethod === 8 ? deflateRawSync(uncompressed) : uncompressed;
    const flags = 0x0800 | (entry.encrypted ? 0x1 : 0);
    const checksum = crc32(uncompressed);
    const declaredSize = entry.declaredUncompressedSize ?? uncompressed.length;
    const unixMode =
      entry.unixMode ?? (entry.name.endsWith("/") ? 0o040755 : 0o100644);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x0403_4b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(compressionMethod, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(declaredSize, 22);
    localHeader.writeUInt16LE(filename.length, 26);
    const localRecord = Buffer.concat([localHeader, filename, compressed]);
    localRecords.push(localRecord);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x0201_4b50, 0);
    centralHeader.writeUInt16LE(((entry.platform ?? 3) << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(compressionMethod, 10);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(declaredSize, 24);
    centralHeader.writeUInt16LE(filename.length, 28);
    centralHeader.writeUInt32LE((unixMode << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralRecords.push(Buffer.concat([centralHeader, filename]));
    localOffset += localRecord.length;
  }

  const centralDirectory = Buffer.concat(centralRecords);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x0605_4b50, 0);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localRecords, centralDirectory, endRecord]);
}

async function prepare(
  dataDirectory: string,
  filename: string,
  bytes: Buffer | string,
  uploadPolicy = policy(),
): Promise<{
  storage: FilesystemArtifactStorage;
  prepared: PreparedDeployment;
}> {
  const storage = new FilesystemArtifactStorage({
    dataDirectory,
    uploadPolicy,
    generateOperationId: () => OPERATION_ID,
  });
  const prepared = await storage.prepareUpload({
    filename,
    stream: Readable.from([bytes]),
  });
  return { storage, prepared };
}

async function expectStorageError(
  promise: Promise<unknown>,
  code: ArtifactStorageError["code"],
): Promise<void> {
  await expect(promise).rejects.toMatchObject({
    name: "ArtifactStorageError",
    code,
  });
}

describe("FilesystemArtifactStorage", () => {
  it("records an exact sub-second temporary peak through prepare, promote, and discard", async () => {
    const dataDirectory = await makeDataDirectory();
    let currentBytes = 0;
    let peakBytes = 0;
    const payload = Buffer.from("<!doctype html><title>exact peak</title>");
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      generateOperationId: () => OPERATION_ID,
      resourceObserver: {
        temporaryBytesChanged(deltaBytes) {
          currentBytes += deltaBytes;
          peakBytes = Math.max(peakBytes, currentBytes);
        },
      },
    });

    const prepared = await storage.prepareUpload({
      filename: "index.html",
      stream: Readable.from([payload]),
    });
    expect(currentBytes).toBe(payload.length * 2);
    expect(peakBytes).toBe(payload.length * 2);

    await storage.promote(prepared, SITE_ID, DEPLOYMENT_ID);
    expect(currentBytes).toBe(payload.length);
    await storage.discard(prepared.operationId);
    expect(currentBytes).toBe(0);
    expect(peakBytes).toBe(payload.length * 2);
  });

  it("keeps observer accounting at zero for absent and zero-byte temporary operations", async () => {
    const dataDirectory = await makeDataDirectory();
    const deltas: number[] = [];
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      generateOperationId: () => OPERATION_ID,
      resourceObserver: {
        temporaryBytesChanged(deltaBytes) {
          deltas.push(deltaBytes);
        },
      },
    });

    await storage.discard(OPERATION_ID);
    const prepared = await storage.prepareUpload({
      filename: "index.html",
      stream: Readable.from([Buffer.alloc(0)]),
    });
    await storage.promote(prepared, SITE_ID, DEPLOYMENT_ID);
    await storage.discard(prepared.operationId);
    expect(deltas).toEqual([]);
  });

  it("increments accepted upload bytes from the real streamed payload", async () => {
    const dataDirectory = await makeDataDirectory();
    const metrics = new ApplicationMetrics();
    const storage = new ObservedArtifactStorage(
      new FilesystemArtifactStorage({
        dataDirectory,
        generateOperationId: () => OPERATION_ID,
      }),
      metrics,
    );
    const payload = Buffer.from("<h1>streamed bytes</h1>");

    await storage.prepareUpload({
      filename: "page.html",
      stream: Readable.from([payload.subarray(0, 7), payload.subarray(7)]),
    });

    expect(await metrics.registry.metrics()).toContain(
      `page_publish_upload_bytes_total{source_kind="html"} ${payload.length}`,
    );
    expect(await metrics.registry.metrics()).toContain(
      'page_storage_operation_duration_seconds_count{operation="prepare",outcome="succeeded"} 1',
    );
  });

  it("records one measured discard failure at the storage boundary", async () => {
    const dataDirectory = await makeDataDirectory();
    const metrics = new ApplicationMetrics();
    const clockValues = [100, 350];
    const storage = new ObservedArtifactStorage(
      new FilesystemArtifactStorage({ dataDirectory }),
      metrics,
      () => clockValues.shift() ?? 350,
    );

    await expect(storage.discard("not-a-uuid")).rejects.toThrow(TypeError);

    const exposition = await metrics.registry.metrics();
    expect(exposition).toContain(
      'page_storage_operation_duration_seconds_sum{operation="discard",outcome="failed"} 0.25',
    );
    expect(exposition).toContain(
      'page_storage_operation_duration_seconds_count{operation="discard",outcome="failed"} 1',
    );
    expect(exposition).toContain(
      'page_storage_failures_total{operation="discard"} 1',
    );
  });

  it("prepares and promotes a single HTML file under UUID-only directories", async () => {
    const dataDirectory = await makeDataDirectory();
    const { storage, prepared } = await prepare(
      dataDirectory,
      "Quarterly Report.HTML",
      "<h1>Ready</h1>",
    );

    expect(prepared).toMatchObject({
      operationId: OPERATION_ID,
      sourceKind: "html",
      sourceFilename: "Quarterly Report.HTML",
      fileCount: 1,
      totalBytes: 14,
    });
    await storage.promote(prepared, SITE_ID, DEPLOYMENT_ID);
    await storage.discard(prepared.operationId);

    const publishedPath = path.join(
      dataDirectory,
      "artifacts",
      SITE_ID,
      DEPLOYMENT_ID,
      "index.html",
    );
    expect(await readFile(publishedPath, "utf8")).toBe("<h1>Ready</h1>");
    expect(await readdir(path.join(dataDirectory, "artifacts"))).toEqual([
      SITE_ID,
    ]);
    await expect(
      stat(path.join(dataDirectory, "tmp", OPERATION_ID)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("extracts a ZIP with nested relative assets and preserves exact byte totals", async () => {
    const dataDirectory = await makeDataDirectory();
    const archive = createZip([
      {
        name: "index.html",
        content: '<img src="assets/logo.png">',
        compressionMethod: 8,
      },
      { name: "assets/", unixMode: 0o040755 },
      {
        name: "assets/logo.png",
        content: Buffer.from([1, 2, 3, 4]),
        compressionMethod: 8,
      },
    ]);

    const { storage, prepared } = await prepare(
      dataDirectory,
      "site.zip",
      archive,
    );
    expect(prepared).toMatchObject({
      sourceKind: "zip",
      fileCount: 2,
      totalBytes: 31,
    });
    await storage.promote(prepared, SITE_ID, DEPLOYMENT_ID);

    expect(
      await readFile(
        path.join(
          dataDirectory,
          "artifacts",
          SITE_ID,
          DEPLOYMENT_ID,
          "assets/logo.png",
        ),
      ),
    ).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it.each([
    ["traversal", "../index.html"],
    ["absolute path", "/index.html"],
    ["Windows absolute path", "C:/index.html"],
    ["backslash path", "folder\\index.html"],
    ["empty segment", "folder//index.html"],
    ["dot segment", "folder/./index.html"],
  ])(
    "rejects a ZIP %s and removes the incomplete operation",
    async (_label, unsafePath) => {
      const dataDirectory = await makeDataDirectory();
      const storage = new FilesystemArtifactStorage({
        dataDirectory,
        generateOperationId: () => OPERATION_ID,
      });

      await expectStorageError(
        storage.prepareUpload({
          filename: "site.zip",
          stream: Readable.from([createZip([{ name: unsafePath }])]),
        }),
        "INVALID_ARTIFACT",
      );
      await expect(
        stat(path.join(dataDirectory, "tmp", OPERATION_ID)),
      ).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.each([
    ["symlink", 0o120777],
    ["Unix socket", 0o140777],
  ])("rejects a %s ZIP entry", async (_label, unixMode) => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      generateOperationId: () => OPERATION_ID,
    });
    const archive = createZip([
      { name: "index.html", content: "ok" },
      { name: "asset.txt", content: "target", unixMode },
    ]);

    await expectStorageError(
      storage.prepareUpload({
        filename: "site.zip",
        stream: Readable.from([archive]),
      }),
      "INVALID_ARTIFACT",
    );
  });

  it.each([
    ["exact duplicate", [{ name: "index.html" }, { name: "index.html" }]],
    [
      "Unicode-normalized duplicate",
      [
        { name: "index.html" },
        { name: "caf\u00e9.txt" },
        { name: "cafe\u0301.txt" },
      ],
    ],
    [
      "case-insensitive collision",
      [{ name: "index.html" }, { name: "Logo.PNG" }, { name: "logo.png" }],
    ],
    [
      "case-insensitive parent collision",
      [
        { name: "index.html" },
        { name: "Assets/a.txt" },
        { name: "assets/b.txt" },
      ],
    ],
    [
      "file used as a parent directory",
      [
        { name: "index.html" },
        { name: "asset.html" },
        { name: "asset.html/a.txt" },
      ],
    ],
    [
      "file replacing an implicit parent directory",
      [
        { name: "index.html" },
        { name: "asset.html/a.txt" },
        { name: "asset.html" },
      ],
    ],
  ])("rejects a ZIP with %s", async (_label, entries) => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      generateOperationId: () => OPERATION_ID,
    });

    await expectStorageError(
      storage.prepareUpload({
        filename: "site.zip",
        stream: Readable.from([createZip(entries)]),
      }),
      "INVALID_ARTIFACT",
    );
  });

  it.each([
    ["encrypted entry", { encrypted: true }],
    ["unsupported compression", { compressionMethod: 99 }],
  ])("rejects an %s", async (_label, options) => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      generateOperationId: () => OPERATION_ID,
    });
    const archive = createZip([
      { name: "index.html", content: "ok", ...options },
    ]);

    await expectStorageError(
      storage.prepareUpload({
        filename: "site.zip",
        stream: Readable.from([archive]),
      }),
      "INVALID_ARTIFACT",
    );
  });

  it.each([
    ".DS_Store",
    "__MACOSX/metadata.txt",
    "assets/.hidden.txt",
    "script.exe",
    "LICENSE",
  ])("rejects disallowed file %s", async (filename) => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      generateOperationId: () => OPERATION_ID,
    });
    const archive = createZip([{ name: "index.html" }, { name: filename }]);

    await expectStorageError(
      storage.prepareUpload({
        filename: "site.zip",
        stream: Readable.from([archive]),
      }),
      "INVALID_ARTIFACT",
    );
  });

  it("rejects a ZIP without a root index.html", async () => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      generateOperationId: () => OPERATION_ID,
    });

    await expectStorageError(
      storage.prepareUpload({
        filename: "site.zip",
        stream: Readable.from([createZip([{ name: "site/index.html" }])]),
      }),
      "INVALID_ARTIFACT",
    );
  });

  it("accepts DOS-created regular files without Unix mode metadata", async () => {
    const dataDirectory = await makeDataDirectory();
    const archive = createZip([
      { name: "index.html", content: "portable", platform: 0, unixMode: 0 },
    ]);

    const { prepared } = await prepare(dataDirectory, "site.zip", archive);

    expect(prepared).toMatchObject({ fileCount: 1, totalBytes: 8 });
  });

  it("accepts DOS-created directory entries without Unix mode metadata", async () => {
    const dataDirectory = await makeDataDirectory();
    const archive = createZip([
      { name: "index.html", content: "portable", platform: 0, unixMode: 0 },
      { name: "assets/", platform: 0, unixMode: 0 },
      {
        name: "assets/app.js",
        content: "portable()",
        platform: 0,
        unixMode: 0,
      },
    ]);

    const { prepared } = await prepare(dataDirectory, "site.zip", archive);

    expect(
      await readFile(
        path.join(prepared.contentDirectory, "assets", "app.js"),
        "utf8",
      ),
    ).toBe("portable()");
  });

  it("preserves a filesystem extraction error instead of reporting an invalid artifact", async () => {
    const dataDirectory = await makeDataDirectory();
    const archivePath = path.join(dataDirectory, "site.zip");
    const blockedContentPath = path.join(dataDirectory, "content-blocker");
    await writeFile(
      archivePath,
      createZip([{ name: "index.html", content: "ready" }]),
    );
    await writeFile(blockedContentPath, "not a directory");

    await expect(
      extractZip(archivePath, blockedContentPath, policy(), () => undefined),
    ).rejects.toMatchObject({
      code: "EEXIST",
    });
  });

  it("rejects a Unix directory whose filename is missing the directory marker", async () => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      generateOperationId: () => OPERATION_ID,
    });
    const archive = createZip([
      { name: "index.html" },
      { name: "assets", unixMode: 0o040755 },
    ]);

    await expectStorageError(
      storage.prepareUpload({
        filename: "site.zip",
        stream: Readable.from([archive]),
      }),
      "INVALID_ARTIFACT",
    );
  });

  it("rejects malformed ZIP bytes and cleans the operation", async () => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      generateOperationId: () => OPERATION_ID,
    });

    await expectStorageError(
      storage.prepareUpload({
        filename: "site.zip",
        stream: Readable.from(["not a zip"]),
      }),
      "INVALID_ARTIFACT",
    );
    await expect(
      stat(path.join(dataDirectory, "tmp", OPERATION_ID)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects ZIP content whose streamed size exceeds its declared metadata", async () => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      uploadPolicy: policy({ maxFileBytes: 2 }),
      generateOperationId: () => OPERATION_ID,
    });
    const archive = createZip([
      {
        name: "index.html",
        content: "1234",
        declaredUncompressedSize: 1,
        compressionMethod: 8,
      },
    ]);

    await expectStorageError(
      storage.prepareUpload({
        filename: "site.zip",
        stream: Readable.from([archive]),
      }),
      "INVALID_ARTIFACT",
    );
  });

  it.each([
    [
      "upload bytes",
      { maxUploadBytes: 100 },
      createZip([{ name: "index.html" }]),
      "uploadBytes",
      100,
    ],
    [
      "single-file bytes",
      { maxFileBytes: 2 },
      createZip([{ name: "index.html", content: "123" }]),
      "singleFileBytes",
      2,
    ],
    [
      "total extracted bytes",
      { maxExtractedBytes: 3 },
      createZip([
        { name: "index.html", content: "12" },
        { name: "a.txt", content: "34" },
      ]),
      "extractedBytes",
      3,
    ],
    [
      "entry count",
      { maxArchiveEntries: 1 },
      createZip([{ name: "index.html" }, { name: "a.txt" }]),
      "archiveEntries",
      1,
    ],
    [
      "path bytes",
      { maxPathBytes: 9 },
      createZip([{ name: "index.html" }]),
      "pathBytes",
      9,
    ],
    [
      "path depth",
      { maxPathDepth: 1 },
      createZip([{ name: "index.html" }, { name: "a/b.txt" }]),
      "pathDepth",
      1,
    ],
  ])(
    "rejects content above the %s limit",
    async (_label, overrides, archive, limit, maximum) => {
      const dataDirectory = await makeDataDirectory();
      const storage = new FilesystemArtifactStorage({
        dataDirectory,
        uploadPolicy: policy(overrides),
        generateOperationId: () => OPERATION_ID,
      });

      await expect(
        storage.prepareUpload({
          filename: "site.zip",
          stream: Readable.from([archive]),
        }),
      ).rejects.toMatchObject({
        name: "ArtifactStorageError",
        code: "LIMIT_EXCEEDED",
        details: { limit, maximum },
      });
    },
  );

  it("accepts values exactly on file, total, entry, path, and depth limits", async () => {
    const dataDirectory = await makeDataDirectory();
    const archive = createZip([
      { name: "index.html", content: "123" },
      { name: "a/b.txt", content: "45" },
    ]);
    const { prepared } = await prepare(dataDirectory, "site.zip", archive, {
      maxUploadBytes: archive.length,
      maxExtractedBytes: 5,
      maxFileBytes: 3,
      maxArchiveEntries: 2,
      maxPathBytes: 10,
      maxPathDepth: 2,
    });

    expect(prepared).toMatchObject({ fileCount: 2, totalBytes: 5 });
  });

  it.each([
    [
      "unsupported source extension",
      "page.md",
      { maxFileBytes: 2 },
      "INVALID_ARTIFACT",
      undefined,
    ],
    [
      "empty source filename",
      "",
      { maxFileBytes: 2 },
      "INVALID_ARTIFACT",
      undefined,
    ],
    [
      "HTML over the single-file limit",
      "page.html",
      { maxFileBytes: 2 },
      "LIMIT_EXCEEDED",
      "singleFileBytes",
    ],
    [
      "HTML over the total extracted limit",
      "page.html",
      { maxExtractedBytes: 2 },
      "LIMIT_EXCEEDED",
      "extractedBytes",
    ],
  ])(
    "rejects %s before content can be published",
    async (_label, filename, overrides, expectedCode, limit) => {
      const dataDirectory = await makeDataDirectory();
      const storage = new FilesystemArtifactStorage({
        dataDirectory,
        uploadPolicy: policy(overrides),
        generateOperationId: () => OPERATION_ID,
      });

      await expect(
        storage.prepareUpload({ filename, stream: Readable.from(["123"]) }),
      ).rejects.toMatchObject({
        name: "ArtifactStorageError",
        code: expectedCode as ArtifactStorageError["code"],
        ...(limit === undefined ? {} : { details: { limit, maximum: 2 } }),
      });
    },
  );

  it("propagates an upload stream I/O failure after cleaning partial bytes", async () => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      generateOperationId: () => OPERATION_ID,
    });
    const failedStream = Readable.from(
      (async function* () {
        yield "partial";
        throw new Error("source disconnected");
      })(),
    );

    await expect(
      storage.prepareUpload({ filename: "page.html", stream: failedStream }),
    ).rejects.toThrow("source disconnected");
    await expect(
      stat(path.join(dataDirectory, "tmp", OPERATION_ID)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes a site and reconciles temporary, trash, and orphan deployments", async () => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({ dataDirectory });
    const referencedPath = path.join(
      dataDirectory,
      "artifacts",
      SITE_ID,
      DEPLOYMENT_ID,
    );
    const orphanPath = path.join(
      dataDirectory,
      "artifacts",
      SITE_ID,
      SECOND_DEPLOYMENT_ID,
    );
    await mkdir(referencedPath, { recursive: true });
    await mkdir(orphanPath, { recursive: true });
    await writeFile(path.join(referencedPath, "index.html"), "kept");
    await writeFile(path.join(orphanPath, "index.html"), "removed");
    const unfinished = path.join(dataDirectory, "tmp", OPERATION_ID);
    const trash = path.join(dataDirectory, "trash", "old");
    await mkdir(unfinished, { recursive: true });
    await mkdir(trash, { recursive: true });

    await storage.reconcile(
      new Set([deploymentStorageKey(SITE_ID, DEPLOYMENT_ID)]),
    );

    expect(
      await readFile(path.join(referencedPath, "index.html"), "utf8"),
    ).toBe("kept");
    await expect(stat(orphanPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(path.join(dataDirectory, "tmp"))).toEqual([]);
    expect(await readdir(path.join(dataDirectory, "trash"))).toEqual([]);

    await storage.removeSite(SITE_ID);
    await expect(
      stat(path.join(dataDirectory, "artifacts", SITE_ID)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes only the requested deployment and cleans the site directory after its last deployment", async () => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({ dataDirectory });
    const siteDirectory = path.join(dataDirectory, "artifacts", SITE_ID);
    const firstDeployment = path.join(siteDirectory, DEPLOYMENT_ID);
    const siblingDeployment = path.join(siteDirectory, SECOND_DEPLOYMENT_ID);
    await mkdir(firstDeployment, { recursive: true });
    await mkdir(siblingDeployment, { recursive: true });
    await writeFile(path.join(firstDeployment, "index.html"), "first");
    await writeFile(path.join(siblingDeployment, "index.html"), "sibling");

    await storage.removeDeployment(SITE_ID, DEPLOYMENT_ID);

    await expect(stat(firstDeployment)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      await readFile(path.join(siblingDeployment, "index.html"), "utf8"),
    ).toBe("sibling");
    expect(await readdir(siteDirectory)).toEqual([SECOND_DEPLOYMENT_ID]);

    await storage.removeDeployment(SITE_ID, SECOND_DEPLOYMENT_ID);

    await expect(stat(siteDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("treats a missing deployment as removed and validates both IDs", async () => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({ dataDirectory });

    await expect(
      storage.removeDeployment(SITE_ID, DEPLOYMENT_ID),
    ).resolves.toBeUndefined();
    await expect(
      storage.removeDeployment("not-a-uuid", DEPLOYMENT_ID),
    ).rejects.toThrow("siteId must be a UUID");
    await expect(
      storage.removeDeployment(SITE_ID, "not-a-uuid"),
    ).rejects.toThrow("deploymentId must be a UUID");
  });

  it("removes unexpected files and non-UUID directories during reconciliation", async () => {
    const dataDirectory = await makeDataDirectory();
    const storage = new FilesystemArtifactStorage({ dataDirectory });
    const artifactsDirectory = path.join(dataDirectory, "artifacts");
    await mkdir(path.join(artifactsDirectory, "not-a-site"), {
      recursive: true,
    });
    await writeFile(path.join(artifactsDirectory, "loose.txt"), "orphan");
    await mkdir(path.join(artifactsDirectory, SITE_ID, "not-a-deployment"), {
      recursive: true,
    });

    await storage.reconcile(new Set());

    expect(await readdir(artifactsDirectory)).toEqual([]);
  });

  it("rejects a forged prepared content path before promote", async () => {
    const dataDirectory = await makeDataDirectory();
    const { storage, prepared } = await prepare(
      dataDirectory,
      "index.html",
      "safe",
    );

    await expect(
      storage.promote(
        { ...prepared, contentDirectory: path.join(dataDirectory, "outside") },
        SITE_ID,
        DEPLOYMENT_ID,
      ),
    ).rejects.toThrow("does not belong");
  });

  it("never replaces an existing immutable deployment directory", async () => {
    const dataDirectory = await makeDataDirectory();
    const first = await prepare(dataDirectory, "index.html", "original");
    await first.storage.promote(first.prepared, SITE_ID, DEPLOYMENT_ID);
    const secondStorage = new FilesystemArtifactStorage({
      dataDirectory,
      generateOperationId: () => SECOND_OPERATION_ID,
    });
    const secondPrepared = await secondStorage.prepareUpload({
      filename: "index.html",
      stream: Readable.from(["replacement"]),
    });

    await expect(
      secondStorage.promote(secondPrepared, SITE_ID, DEPLOYMENT_ID),
    ).rejects.toThrow("already exists");
    expect(
      await readFile(
        path.join(
          dataDirectory,
          "artifacts",
          SITE_ID,
          DEPLOYMENT_ID,
          "index.html",
        ),
        "utf8",
      ),
    ).toBe("original");
  });
});

describe("FilesystemArtifactReader", () => {
  it("reads files and directory indexes with allowlisted content types and deployment-specific ETags", async () => {
    const dataDirectory = await makeDataDirectory();
    const { storage, prepared } = await prepare(
      dataDirectory,
      "site.zip",
      createZip([
        { name: "index.html", content: "home" },
        { name: "docs/index.html", content: "docs" },
        { name: "assets/app.js", content: "alert(1)" },
      ]),
    );
    await storage.promote(prepared, SITE_ID, DEPLOYMENT_ID);
    const reader = new FilesystemArtifactReader(dataDirectory);

    const root = await reader.read(SITE_ID, DEPLOYMENT_ID, "");
    const docs = await reader.read(SITE_ID, DEPLOYMENT_ID, "docs/");
    const script = await reader.read(SITE_ID, DEPLOYMENT_ID, "assets%2Fapp.js");

    expect(root).toMatchObject({
      size: 4,
      contentType: "text/html; charset=utf-8",
    });
    expect(root?.etag).toMatch(/^"[A-Za-z0-9_-]+"$/u);
    expect(await consume(root?.openStream())).toBe("home");
    expect(await consume(docs?.openStream())).toBe("docs");
    expect(script).toBeNull();
    const directScript = await reader.read(
      SITE_ID,
      DEPLOYMENT_ID,
      "assets/app.js",
    );
    expect(directScript?.contentType).toBe("text/javascript; charset=utf-8");
    expect(await consume(directScript?.openStream())).toBe("alert(1)");
  });

  it("resolves decomposed Unicode URL segments to NFC-normalized uploaded paths", async () => {
    const dataDirectory = await makeDataDirectory();
    const { storage, prepared } = await prepare(
      dataDirectory,
      "site.zip",
      createZip([
        { name: "index.html", content: "home" },
        { name: "caf\u00e9/rapport.html", content: "normalized" },
      ]),
    );
    await storage.promote(prepared, SITE_ID, DEPLOYMENT_ID);
    const reader = new FilesystemArtifactReader(dataDirectory);

    const artifact = await reader.read(
      SITE_ID,
      DEPLOYMENT_ID,
      "cafe%CC%81/rapport.html",
    );

    expect(await consume(artifact?.openStream())).toBe("normalized");
  });

  it.each([
    "../index.html",
    "%2e%2e/index.html",
    "/index.html",
    "a//index.html",
    "a\\index.html",
    "%",
    "%5cindex.html",
  ])("returns null for unsafe raw path %s", async (rawPath) => {
    const reader = new FilesystemArtifactReader(await makeDataDirectory());
    expect(await reader.read(SITE_ID, DEPLOYMENT_ID, rawPath)).toBeNull();
  });

  it("returns null for missing files and symlinks", async () => {
    const dataDirectory = await makeDataDirectory();
    const deploymentPath = path.join(
      dataDirectory,
      "artifacts",
      SITE_ID,
      DEPLOYMENT_ID,
    );
    await mkdir(deploymentPath, { recursive: true });
    await writeFile(path.join(deploymentPath, "index.html"), "safe");
    await symlink(
      path.join(deploymentPath, "index.html"),
      path.join(deploymentPath, "link.html"),
    );
    const reader = new FilesystemArtifactReader(dataDirectory);

    expect(
      await reader.read(SITE_ID, DEPLOYMENT_ID, "missing.html"),
    ).toBeNull();
    expect(await reader.read(SITE_ID, DEPLOYMENT_ID, "link.html")).toBeNull();
  });

  it("returns null for invalid IDs, unknown extensions, directories, and symlinked parent paths", async () => {
    const dataDirectory = await makeDataDirectory();
    const deploymentPath = path.join(
      dataDirectory,
      "artifacts",
      SITE_ID,
      DEPLOYMENT_ID,
    );
    const outsidePath = path.join(dataDirectory, "outside");
    await mkdir(deploymentPath, { recursive: true });
    await mkdir(outsidePath, { recursive: true });
    await writeFile(path.join(deploymentPath, "payload.exe"), "no");
    await mkdir(path.join(deploymentPath, "folder.html"));
    await symlink(outsidePath, path.join(deploymentPath, "linked"));
    const reader = new FilesystemArtifactReader(dataDirectory);

    expect(
      await reader.read("not-a-uuid", DEPLOYMENT_ID, "index.html"),
    ).toBeNull();
    expect(await reader.read(SITE_ID, "not-a-uuid", "index.html")).toBeNull();
    expect(await reader.read(SITE_ID, DEPLOYMENT_ID, "payload.exe")).toBeNull();
    expect(await reader.read(SITE_ID, DEPLOYMENT_ID, "folder.html")).toBeNull();
    expect(
      await reader.read(SITE_ID, DEPLOYMENT_ID, "linked/index.html"),
    ).toBeNull();
  });
});

async function consume(
  stream: NodeJS.ReadableStream | undefined,
): Promise<string> {
  if (stream === undefined) {
    throw new Error("Expected a readable stream");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
