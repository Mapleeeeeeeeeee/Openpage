import { createReadStream } from "node:fs";
import { open, opendir, stat } from "node:fs/promises";
import path from "node:path";
import { createInflateRaw } from "node:zlib";

export async function verifyDirectoryFixture(input: {
  root: string;
  fileCount: number;
  totalBytes: number;
}): Promise<void> {
  const files: string[] = [];
  let totalBytes = 0;
  const pending = [input.root];
  while (pending.length > 0) {
    const directory = pending.pop();
    if (directory === undefined) break;
    for await (const entry of await opendir(directory)) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(entryPath);
      else if (entry.isFile()) {
        files.push(path.relative(input.root, entryPath));
        totalBytes += (await stat(entryPath)).size;
      } else throw new Error("Directory fixture contains a non-file entry");
    }
  }
  if (
    files.length !== input.fileCount ||
    totalBytes !== input.totalBytes ||
    files.filter((name) => name === "index.html").length !== 1
  ) {
    throw new Error("Directory fixture count, bytes, or root index differs");
  }
}

export async function verifyZipFixture(input: {
  filePath: string;
  sourceBytes: number;
  expandedBytes: number;
  fileCount: number;
}): Promise<void> {
  if ((await stat(input.filePath)).size !== input.sourceBytes)
    throw new Error("ZIP source byte count differs");
  const file = await open(input.filePath, "r");
  try {
    const end = Buffer.alloc(22);
    await file.read(end, 0, end.length, input.sourceBytes - end.length);
    if (end.readUInt32LE(0) !== 0x06054b50)
      throw new Error("ZIP end record is missing");
    const entryCount = end.readUInt16LE(10);
    const centralBytes = end.readUInt32LE(12);
    const centralOffset = end.readUInt32LE(16);
    if (entryCount !== input.fileCount)
      throw new Error("ZIP central-directory entry count differs");
    const central = Buffer.alloc(centralBytes);
    await file.read(central, 0, central.length, centralOffset);
    let cursor = 0;
    let expanded = 0;
    let rootIndexes = 0;
    const entries: Array<{
      name: string;
      crc: number;
      compressedBytes: number;
      expandedBytes: number;
      localOffset: number;
    }> = [];
    while (cursor < central.length) {
      if (central.readUInt32LE(cursor) !== 0x02014b50)
        throw new Error("ZIP central-directory record is malformed");
      const nameBytes = central.readUInt16LE(cursor + 28);
      const extraBytes = central.readUInt16LE(cursor + 30);
      const commentBytes = central.readUInt16LE(cursor + 32);
      const name = central
        .subarray(cursor + 46, cursor + 46 + nameBytes)
        .toString("utf8");
      const entry = {
        name,
        crc: central.readUInt32LE(cursor + 16),
        compressedBytes: central.readUInt32LE(cursor + 20),
        expandedBytes: central.readUInt32LE(cursor + 24),
        localOffset: central.readUInt32LE(cursor + 42),
      };
      entries.push(entry);
      expanded += entry.expandedBytes;
      if (name === "index.html") rootIndexes += 1;
      cursor += 46 + nameBytes + extraBytes + commentBytes;
    }
    if (
      entries.length !== input.fileCount ||
      expanded !== input.expandedBytes ||
      rootIndexes !== 1
    )
      throw new Error(
        "ZIP manifest count, expanded bytes, or root index differs",
      );
    for (const entry of entries) {
      const local = Buffer.alloc(30);
      await file.read(local, 0, local.length, entry.localOffset);
      if (local.readUInt32LE(0) !== 0x04034b50)
        throw new Error("ZIP local record is malformed");
      const dataOffset =
        entry.localOffset +
        30 +
        local.readUInt16LE(26) +
        local.readUInt16LE(28);
      const measured = await streamCrc(
        input.filePath,
        dataOffset,
        entry.compressedBytes,
      );
      if (measured.bytes !== entry.expandedBytes || measured.crc !== entry.crc)
        throw new Error(
          `ZIP entry ${entry.name} failed streamed CRC verification`,
        );
    }
  } finally {
    await file.close();
  }
}

async function streamCrc(
  filePath: string,
  offset: number,
  compressedBytes: number,
): Promise<{ bytes: number; crc: number }> {
  const inflater = createInflateRaw();
  const source = createReadStream(filePath, {
    start: offset,
    end: offset + compressedBytes - 1,
  });
  let crc = 0xffffffff;
  let bytes = 0;
  source.pipe(inflater);
  for await (const chunk of inflater) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    for (const byte of buffer) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1)
        crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return { bytes, crc: (crc ^ 0xffffffff) >>> 0 };
}
