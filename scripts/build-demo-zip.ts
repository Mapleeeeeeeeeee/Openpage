import { constants } from "node:fs";
import { access, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";

type SourceEntry = {
  name: string;
  content: Buffer;
};

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const workspaceDirectory = path.resolve(scriptDirectory, "..");
export const defaultDemoSourceDirectory = path.join(
  workspaceDirectory,
  "examples",
  "demos",
  "demo-site",
);
export const defaultDemoZipPath = path.join(
  workspaceDirectory,
  "examples",
  "demos",
  "demo-site.zip",
);

const utf8Flag = 0x0800;
const compressionMethod = 8;
const dosTime = 0;
const dosDate = 0x0021;
const unixRegularFileMode = (0o100644 << 16) >>> 0;
const crcTable = createCrcTable();

export async function createDemoZip(
  sourceDirectory = defaultDemoSourceDirectory,
): Promise<Buffer> {
  const entries = await readSourceEntries(sourceDirectory);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.content, { level: 9 });
    const checksum = crc32(entry.content);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(utf8Flag, 6);
    localHeader.writeUInt16LE(compressionMethod, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.content.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, name, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(utf8Flag, 8);
    centralHeader.writeUInt16LE(compressionMethod, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.content.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(unixRegularFileMode, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralParts.push(centralHeader, name);

    localOffset += localHeader.length + name.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localOffset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, end]);
}

export async function buildDemoZip(
  outputPath = defaultDemoZipPath,
  sourceDirectory = defaultDemoSourceDirectory,
): Promise<Buffer> {
  const archive = await createDemoZip(sourceDirectory);
  await writeFile(outputPath, archive);
  return archive;
}

async function readSourceEntries(sourceDirectory: string): Promise<SourceEntry[]> {
  const sourceStats = await stat(sourceDirectory);
  if (!sourceStats.isDirectory()) {
    throw new TypeError(`Demo source is not a directory: ${sourceDirectory}`);
  }

  const entries: SourceEntry[] = [];
  await walk(sourceDirectory, "", entries);
  if (!entries.some((entry) => entry.name === "index.html")) {
    throw new Error("Demo source must contain index.html at its root");
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
}

async function walk(
  sourceDirectory: string,
  relativeDirectory: string,
  entries: SourceEntry[],
): Promise<void> {
  const directory = path.join(sourceDirectory, relativeDirectory);
  const children = await readdir(directory, { withFileTypes: true });
  children.sort((left, right) => left.name.localeCompare(right.name, "en"));

  for (const child of children) {
    if (child.name.startsWith(".")) {
      throw new Error(`Demo source must not contain hidden entries: ${child.name}`);
    }
    const relativePath = path.posix.join(relativeDirectory.split(path.sep).join("/"), child.name);
    const absolutePath = path.join(directory, child.name);
    if (child.isSymbolicLink()) {
      throw new Error(`Demo source must not contain symbolic links: ${relativePath}`);
    }
    if (child.isDirectory()) {
      await walk(sourceDirectory, relativePath, entries);
      continue;
    }
    if (!child.isFile()) {
      throw new Error(`Demo source must contain only regular files: ${relativePath}`);
    }
    entries.push({ name: relativePath, content: await readFile(absolutePath) });
  }
}

function crc32(content: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of content) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createCrcTable(): Uint32Array {
  return Uint32Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    }
    return value >>> 0;
  });
}

async function run(): Promise<void> {
  const checkOnly = process.argv.slice(2).includes("--check");
  const archive = await createDemoZip();
  if (checkOnly) {
    await access(defaultDemoZipPath, constants.R_OK);
    const committed = await readFile(defaultDemoZipPath);
    if (!archive.equals(committed)) {
      throw new Error("examples/demos/demo-site.zip is stale; run pnpm demo:build");
    }
    process.stdout.write("examples/demos/demo-site.zip is reproducible and up to date\n");
    return;
  }
  await writeFile(defaultDemoZipPath, archive);
  process.stdout.write(`Built examples/demos/demo-site.zip (${archive.length} bytes)\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run();
}
