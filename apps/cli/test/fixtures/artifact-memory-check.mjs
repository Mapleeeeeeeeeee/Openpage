import { open, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { NodeArtifactPreparer } from "../../dist/artifacts/index.js";

const PAYLOAD_BYTES = 128 * 1_024 * 1_024;
const MAX_RSS_DELTA_BYTES = 64 * 1_024 * 1_024;
const kind = process.argv[2];

if (kind !== "html" && kind !== "zip") {
  throw new Error("Expected html or zip");
}

const root = await mkdtemp(path.join(tmpdir(), "artifact-memory-check-"));
const sourcePath = path.join(
  root,
  kind === "html" ? "large.html" : "large.zip",
);
let prepared;
try {
  if (kind === "html") {
    await createSparseHtml(sourcePath);
  } else {
    await createSparseStoredZip(sourcePath);
  }

  global.gc?.();
  const beforeRss = process.memoryUsage.rss();
  prepared = await new NodeArtifactPreparer().prepare(
    sourcePath,
    new AbortController().signal,
  );
  const afterPrepareRss = process.memoryUsage.rss();
  const reader = prepared.file.stream().getReader();
  const firstChunk = await reader.read();
  const afterFirstReadRss = process.memoryUsage.rss();
  const completedWhilePaused = await settlesWithin(reader.closed, 50);
  await reader.cancel();
  await prepared.dispose();
  prepared = undefined;

  const rssDelta = Math.max(afterPrepareRss, afterFirstReadRss) - beforeRss;
  const temporaryEntries = (await readdir(root)).filter((filename) =>
    filename.startsWith("openpage-"),
  );
  const result = {
    kind,
    payloadBytes: PAYLOAD_BYTES,
    firstChunkBytes: firstChunk.value?.byteLength ?? 0,
    completedWhilePaused,
    rssDelta,
    maximumRssDelta: MAX_RSS_DELTA_BYTES,
    temporaryEntries,
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (
    firstChunk.done ||
    completedWhilePaused ||
    rssDelta >= MAX_RSS_DELTA_BYTES ||
    temporaryEntries.length !== 0
  ) {
    process.exitCode = 1;
  }
} finally {
  await prepared?.dispose();
  await rm(root, { force: true, recursive: true });
}

async function createSparseHtml(destination) {
  const handle = await open(destination, "wx", 0o600);
  try {
    await handle.truncate(PAYLOAD_BYTES);
    await handle.write(Buffer.from("<!doctype html>"), 0, 15, 0);
  } finally {
    await handle.close();
  }
}

async function createSparseStoredZip(destination) {
  const filename = Buffer.from("index.html", "utf8");
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0x0800, 6);
  localHeader.writeUInt32LE(PAYLOAD_BYTES, 18);
  localHeader.writeUInt32LE(PAYLOAD_BYTES, 22);
  localHeader.writeUInt16LE(filename.length, 26);

  const dataOffset = localHeader.length + filename.length;
  const centralOffset = dataOffset + PAYLOAD_BYTES;
  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(0x031e, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0x0800, 8);
  centralHeader.writeUInt32LE(PAYLOAD_BYTES, 20);
  centralHeader.writeUInt32LE(PAYLOAD_BYTES, 24);
  centralHeader.writeUInt16LE(filename.length, 28);
  centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralHeader.length + filename.length, 12);
  end.writeUInt32LE(centralOffset, 16);

  const handle = await open(destination, "wx", 0o600);
  try {
    await handle.writev([localHeader, filename], 0);
    await handle.truncate(
      centralOffset + centralHeader.length + filename.length + end.length,
    );
    await handle.writev([centralHeader, filename, end], centralOffset);
  } finally {
    await handle.close();
  }
}

async function settlesWithin(promise, milliseconds) {
  let timer;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
