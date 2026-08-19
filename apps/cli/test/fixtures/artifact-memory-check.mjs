import { open, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";

import { runCli } from "../../dist/cli.js";

const PAYLOAD_BYTES = 128 * 1_024 * 1_024;
const KIBIBYTE_BYTES = 1_024;
const kind = process.argv[2];
const apiUrl = process.argv[3];

if ((kind !== "html" && kind !== "zip") || apiUrl === undefined) {
  throw new Error("Expected artifact kind and API URL");
}
if (typeof process.send !== "function") {
  throw new Error("The streaming fixture requires an IPC channel");
}

const root = await mkdtemp(path.join(tmpdir(), "artifact-memory-check-"));
const sourcePath = path.join(
  root,
  kind === "html" ? "large.html" : "large.zip",
);
let completed = false;
let stdout = "";
let stderr = "";
let rootRemoved = false;

try {
  if (kind === "html") {
    await createSparseHtml(sourcePath);
  } else {
    await createSparseStoredZip(sourcePath);
  }
  global.gc?.();
  const baselinePeakRssBytes = peakResidentSetBytes();

  process.on("message", (message) => {
    if (
      typeof message !== "object" ||
      message === null ||
      message.type !== "measure"
    ) {
      return;
    }
    const peakRssBytes = peakResidentSetBytes();
    process.send?.({
      type: "measurement",
      completed,
      payloadBytes: PAYLOAD_BYTES,
      platform: process.platform,
      baselinePeakRssBytes,
      peakRssBytes,
      peakRssDeltaBytes: peakRssBytes - baselinePeakRssBytes,
    });
  });

  const exitCode = await runCli(
    ["deploy", sourcePath, "--json", "--api-url", apiUrl],
    {
      environment: {},
      stdout: { write: (chunk) => (stdout += chunk) },
      stderr: { write: (chunk) => (stderr += chunk) },
    },
  );
  completed = true;
  const temporaryEntries = (await readdir(root)).filter(
    (filename) => filename !== path.basename(sourcePath),
  );
  await rm(root, { force: true, recursive: true });
  rootRemoved = true;
  await new Promise((resolve, reject) => {
    process.send(
      {
        type: "completed",
        exitCode,
        stdout,
        stderr,
        rootRemoved,
        temporaryEntries,
      },
      (error) => {
        if (error) {
          reject(error);
          return;
        }
        process.disconnect();
        resolve();
      },
    );
  });
  process.exit(exitCode);
} finally {
  if (!rootRemoved) {
    await rm(root, { force: true, recursive: true });
  }
}

function peakResidentSetBytes() {
  const maxRssKibibytes = process.resourceUsage().maxRSS;
  if (!Number.isSafeInteger(maxRssKibibytes) || maxRssKibibytes <= 0) {
    throw new Error(
      `Peak resident set size is unavailable on ${process.platform}`,
    );
  }
  return maxRssKibibytes * KIBIBYTE_BYTES;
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
  const checksum = crc32OfZeros(PAYLOAD_BYTES);
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0x0800, 6);
  localHeader.writeUInt32LE(checksum, 14);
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
  centralHeader.writeUInt32LE(checksum, 16);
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

function crc32OfZeros(byteLength) {
  const chunk = Buffer.alloc(1 * 1_024 * 1_024);
  let checksum = 0;
  for (let offset = 0; offset < byteLength; offset += chunk.length) {
    checksum = crc32(chunk, checksum);
  }
  return checksum;
}
