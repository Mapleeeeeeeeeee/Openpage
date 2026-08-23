#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import {
  ARCHIVE_SCHEMA_VERSION,
  ARCHIVE_LIMITS as LIMITS,
  ARCHIVE_ROOTS,
  LICENSE_ASSET,
  LICENSE_SHA256,
  SKILL_NAMES,
  STABLE_VERSION_PATTERN,
} from "./distribution-contract.mjs";
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const SHA256 = /^[a-f0-9]{64}$/u;

function fail(message) {
  throw new Error(`Invalid Openpage archive: ${message}`);
}

function decode(buffer, label) {
  try {
    return UTF8.decode(buffer);
  } catch {
    fail(`${label} is not valid UTF-8`);
  }
}

function trimNul(buffer) {
  const end = buffer.indexOf(0);
  return buffer.subarray(0, end === -1 ? buffer.length : end);
}

function parseOctal(buffer, label) {
  const text = decode(buffer, label).replace(/\0.*$/su, "").trim();
  if (!/^[0-7]+$/u.test(text)) fail(`${label} is not canonical octal`);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) fail(`${label} is outside the safe range`);
  return value;
}

function tarChecksum(header) {
  let value = 0;
  for (let index = 0; index < header.length; index += 1) {
    value += index >= 148 && index < 156 ? 32 : header[index];
  }
  return value;
}

function validatePath(value, label = "path") {
  if (
    value.length === 0 ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    fail(
      `${label} is not a safe relative POSIX path: ${JSON.stringify(value)}`,
    );
  }
  const segments = value.split("/");
  if (
    Buffer.byteLength(value) > LIMITS.pathBytes ||
    segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        Buffer.byteLength(segment) > LIMITS.pathSegmentBytes,
    )
  ) {
    fail(`${label} contains a forbidden segment: ${JSON.stringify(value)}`);
  }
  return value;
}

function validateLinkTarget(value, label) {
  if (
    value.length === 0 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    Buffer.byteLength(value) > LIMITS.pathBytes ||
    value
      .split("/")
      .some(
        (segment) =>
          segment === "" ||
          Buffer.byteLength(segment) > LIMITS.pathSegmentBytes,
      )
  )
    fail(
      `${label} is not a safe relative POSIX target: ${JSON.stringify(value)}`,
    );
  return value;
}

function parsePax(content) {
  const result = Object.create(null);
  let offset = 0;
  while (offset < content.length) {
    const space = content.indexOf(0x20, offset);
    if (space < 0) fail("malformed PAX record length");
    const lengthText = content.toString("ascii", offset, space);
    if (!/^[1-9][0-9]*$/u.test(lengthText)) fail("malformed PAX record length");
    const length = Number(lengthText);
    const end = offset + length;
    if (
      !Number.isSafeInteger(length) ||
      end > content.length ||
      content[end - 1] !== 0x0a
    ) {
      fail("PAX record exceeds its header");
    }
    const record = decode(content.subarray(space + 1, end - 1), "PAX record");
    const equals = record.indexOf("=");
    if (equals <= 0) fail("malformed PAX key/value");
    const key = record.slice(0, equals);
    const value = record.slice(equals + 1);
    if (!new Set(["path", "linkpath", "size", "mtime"]).has(key)) {
      fail(`unsupported PAX key: ${key}`);
    }
    if (Object.hasOwn(result, key)) fail(`duplicate PAX key: ${key}`);
    result[key] = value;
    offset = end;
  }
  return result;
}

function headerPath(header) {
  const name = decode(trimNul(header.subarray(0, 100)), "tar path");
  const prefix = decode(trimNul(header.subarray(345, 500)), "tar prefix");
  return prefix ? `${prefix}/${name}` : name;
}

class ExactStreamReader {
  #iterator;
  #chunk = Buffer.alloc(0);
  #offset = 0;
  #total = 0;

  constructor(stream) {
    this.#iterator = stream[Symbol.asyncIterator]();
  }

  async read(size, consume, allowEof = false) {
    let remaining = size;
    let consumed = false;
    while (remaining > 0) {
      if (this.#offset === this.#chunk.length) {
        const next = await this.#iterator.next();
        if (next.done) {
          if (allowEof && !consumed) return false;
          fail("truncated tar entry");
        }
        this.#chunk = Buffer.from(next.value);
        this.#offset = 0;
      }
      const length = Math.min(remaining, this.#chunk.length - this.#offset);
      const slice = this.#chunk.subarray(this.#offset, this.#offset + length);
      this.#offset += length;
      remaining -= length;
      consumed = true;
      this.#total += length;
      if (this.#total > LIMITS.uncompressedBytes)
        fail("uncompressed size limit exceeded");
      await consume(slice);
    }
    return true;
  }

  async drainZeros() {
    const validate = (chunk) => {
      this.#total += chunk.length;
      if (this.#total > LIMITS.uncompressedBytes)
        fail("uncompressed size limit exceeded");
      if (!chunk.every((byte) => byte === 0))
        fail("archive has trailing non-zero data");
    };
    if (this.#offset < this.#chunk.length) {
      validate(this.#chunk.subarray(this.#offset));
      this.#offset = this.#chunk.length;
    }
    while (true) {
      const next = await this.#iterator.next();
      if (next.done) return;
      validate(Buffer.from(next.value));
    }
  }
}

async function scanTarGzip(archivePath, { visitor, manifestPath } = {}) {
  const gunzip = createGunzip();
  const input = createReadStream(archivePath, { highWaterMark: 64 * 1024 });
  input.pipe(gunzip);
  const reader = new ExactStreamReader(gunzip);
  const entries = [];
  const paths = new Set();
  let pendingPax;
  let zeroBlocks = 0;
  let archiveMtime;
  try {
    while (true) {
      const header = Buffer.allocUnsafe(512);
      let headerOffset = 0;
      const present = await reader.read(
        512,
        (chunk) => {
          chunk.copy(header, headerOffset);
          headerOffset += chunk.length;
        },
        true,
      );
      if (!present) break;
      if (header.every((byte) => byte === 0)) {
        zeroBlocks += 1;
        if (zeroBlocks === 2) break;
        continue;
      }
      if (zeroBlocks !== 0)
        fail("non-zero header after archive terminator began");
      const storedChecksum = parseOctal(
        header.subarray(148, 156),
        "tar checksum",
      );
      if (storedChecksum !== tarChecksum(header))
        fail("tar header checksum mismatch");
      if (
        parseOctal(header.subarray(108, 116), "tar uid") !== 0 ||
        parseOctal(header.subarray(116, 124), "tar gid") !== 0
      )
        fail("tar uid and gid must be zero");
      if (
        !header.subarray(257, 263).equals(Buffer.from("ustar\0")) ||
        !header.subarray(263, 265).equals(Buffer.from("00"))
      )
        fail("tar header must use POSIX ustar format");
      if (
        trimNul(header.subarray(265, 297)).length !== 0 ||
        trimNul(header.subarray(297, 329)).length !== 0
      )
        fail("tar owner and group names must be empty");
      const typeFlag = String.fromCharCode(header[156] || 0x30);
      if (!["0", "\0", "5", "2", "x"].includes(typeFlag))
        fail(`unsupported tar entry type: ${JSON.stringify(typeFlag)}`);
      const headerSize = parseOctal(header.subarray(124, 136), "tar size");
      let entrySize = headerSize;
      if (typeFlag !== "x" && pendingPax?.size !== undefined) {
        if (!/^(0|[1-9][0-9]*)$/u.test(pendingPax.size))
          fail("PAX size is invalid");
        entrySize = Number(pendingPax.size);
      }
      if (!Number.isSafeInteger(entrySize) || entrySize > LIMITS.fileBytes)
        fail("single entry size limit exceeded");
      if (typeFlag === "x" && entrySize > LIMITS.paxBytes)
        fail("PAX header size limit exceeded");

      if (typeFlag === "x") {
        if (pendingPax !== undefined)
          fail("consecutive PAX headers are not supported");
        const chunks = [];
        await reader.read(entrySize, (chunk) =>
          chunks.push(Buffer.from(chunk)),
        );
        const padding = (512 - (entrySize % 512)) % 512;
        await reader.read(padding, (chunk) => {
          if (!chunk.every((byte) => byte === 0)) fail("non-zero tar padding");
        });
        pendingPax = parsePax(Buffer.concat(chunks));
        continue;
      }
      const pax = pendingPax ?? Object.create(null);
      pendingPax = undefined;
      if (
        pax.mtime !== undefined &&
        !/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/u.test(pax.mtime)
      )
        fail("PAX mtime is invalid");
      const effectiveMtime =
        pax.mtime ?? String(parseOctal(header.subarray(136, 148), "tar mtime"));
      if (archiveMtime === undefined) archiveMtime = effectiveMtime;
      else if (effectiveMtime !== archiveMtime)
        fail("tar entries do not share one deterministic mtime");
      let entryPath = pax.path ?? headerPath(header);
      if (typeFlag === "5" && entryPath.endsWith("/"))
        entryPath = entryPath.slice(0, -1);
      validatePath(entryPath);
      if (paths.has(entryPath)) fail(`duplicate path: ${entryPath}`);
      paths.add(entryPath);
      const mode = parseOctal(header.subarray(100, 108), "tar mode") & 0o777;
      const target =
        pax.linkpath ??
        decode(trimNul(header.subarray(157, 257)), "link target");
      if (typeFlag === "2")
        validateLinkTarget(target, `symlink target for ${entryPath}`);
      if (typeFlag !== "0" && typeFlag !== "\0" && entrySize !== 0)
        fail(`non-file entry has content: ${entryPath}`);
      const type =
        typeFlag === "5" ? "directory" : typeFlag === "2" ? "symlink" : "file";
      const baseEntry = {
        path: entryPath,
        type,
        mode,
        ...(type === "symlink" ? { target } : {}),
        ...(type === "file" ? { size: entrySize } : {}),
      };
      if (entryPath === manifestPath && entrySize > LIMITS.manifestBytes)
        fail("manifest.json size limit exceeded");
      const sink = await visitor?.start?.(baseEntry, entries.length);
      const digest = type === "file" ? createHash("sha256") : undefined;
      const magic = Buffer.alloc(4);
      let magicLength = 0;
      const manifestChunks = entryPath === manifestPath ? [] : undefined;
      let sinkCompleted = false;
      try {
        await reader.read(entrySize, async (chunk) => {
          digest?.update(chunk);
          if (magicLength < 4) {
            const count = Math.min(4 - magicLength, chunk.length);
            chunk.copy(magic, magicLength, 0, count);
            magicLength += count;
          }
          manifestChunks?.push(Buffer.from(chunk));
          await sink?.write?.(chunk);
        });
        const padding = (512 - (entrySize % 512)) % 512;
        await reader.read(padding, (chunk) => {
          if (!chunk.every((byte) => byte === 0)) fail("non-zero tar padding");
        });
        await sink?.end?.();
        sinkCompleted = true;
      } finally {
        if (!sinkCompleted) await sink?.abort?.();
      }
      entries.push({
        ...baseEntry,
        ...(type === "file"
          ? {
              sha256: digest.digest("hex"),
              magic: magic.subarray(0, magicLength).toString("hex"),
              ...(manifestChunks === undefined
                ? {}
                : { content: Buffer.concat(manifestChunks) }),
            }
          : {}),
      });
      if (entries.length > LIMITS.entries) fail("entry count limit exceeded");
    }
    if (pendingPax !== undefined) fail("PAX header has no following entry");
    if (zeroBlocks !== 2) fail("archive is missing two zero terminator blocks");
    await reader.drainZeros();
    return entries;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("Invalid Openpage archive:")
    )
      throw error;
    fail(
      `gzip decompression failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    input.destroy();
    gunzip.destroy();
  }
}

export function parseTarBuffer(tarBuffer) {
  if (tarBuffer.length > LIMITS.uncompressedBytes)
    fail("uncompressed size limit exceeded");
  const entries = [];
  const paths = new Set();
  let offset = 0;
  let pendingPax;
  let zeroBlocks = 0;
  let archiveMtime;
  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((byte) => byte === 0)) {
      zeroBlocks += 1;
      if (zeroBlocks === 2) break;
      continue;
    }
    if (zeroBlocks !== 0)
      fail("non-zero header after archive terminator began");
    const storedChecksum = parseOctal(
      header.subarray(148, 156),
      "tar checksum",
    );
    if (storedChecksum !== tarChecksum(header))
      fail("tar header checksum mismatch");
    if (
      parseOctal(header.subarray(108, 116), "tar uid") !== 0 ||
      parseOctal(header.subarray(116, 124), "tar gid") !== 0
    )
      fail("tar uid and gid must be zero");
    if (
      !header.subarray(257, 263).equals(Buffer.from("ustar\0")) ||
      !header.subarray(263, 265).equals(Buffer.from("00"))
    )
      fail("tar header must use POSIX ustar format");
    if (
      trimNul(header.subarray(265, 297)).length !== 0 ||
      trimNul(header.subarray(297, 329)).length !== 0
    )
      fail("tar owner and group names must be empty");
    const typeFlag = String.fromCharCode(header[156] || 0x30);
    if (!["0", "\0", "5", "2", "x"].includes(typeFlag)) {
      fail(`unsupported tar entry type: ${JSON.stringify(typeFlag)}`);
    }
    const headerSize = parseOctal(header.subarray(124, 136), "tar size");
    let entrySize = headerSize;
    if (typeFlag !== "x" && pendingPax?.size !== undefined) {
      if (!/^(0|[1-9][0-9]*)$/u.test(pendingPax.size))
        fail("PAX size is invalid");
      entrySize = Number(pendingPax.size);
    }
    if (!Number.isSafeInteger(entrySize) || entrySize > LIMITS.fileBytes)
      fail("single entry size limit exceeded");
    const paddedSize = Math.ceil(entrySize / 512) * 512;
    if (offset + paddedSize > tarBuffer.length) fail("truncated tar entry");
    const content = tarBuffer.subarray(offset, offset + entrySize);
    offset += paddedSize;

    if (typeFlag === "x") {
      if (pendingPax !== undefined)
        fail("consecutive PAX headers are not supported");
      pendingPax = parsePax(content);
      continue;
    }
    const pax = pendingPax ?? Object.create(null);
    pendingPax = undefined;
    if (
      pax.mtime !== undefined &&
      !/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/u.test(pax.mtime)
    ) {
      fail("PAX mtime is invalid");
    }
    const effectiveMtime =
      pax.mtime ?? String(parseOctal(header.subarray(136, 148), "tar mtime"));
    if (archiveMtime === undefined) archiveMtime = effectiveMtime;
    else if (effectiveMtime !== archiveMtime)
      fail("tar entries do not share one deterministic mtime");
    let entryPath = pax.path ?? headerPath(header);
    if (typeFlag === "5" && entryPath.endsWith("/"))
      entryPath = entryPath.slice(0, -1);
    validatePath(entryPath);
    if (paths.has(entryPath)) fail(`duplicate path: ${entryPath}`);
    paths.add(entryPath);
    const mode = parseOctal(header.subarray(100, 108), "tar mode") & 0o777;
    const target =
      pax.linkpath ?? decode(trimNul(header.subarray(157, 257)), "link target");
    if (typeFlag === "2")
      validateLinkTarget(target, `symlink target for ${entryPath}`);
    if (typeFlag !== "0" && typeFlag !== "\0" && entrySize !== 0) {
      fail(`non-file entry has content: ${entryPath}`);
    }
    entries.push({
      path: entryPath,
      type:
        typeFlag === "5" ? "directory" : typeFlag === "2" ? "symlink" : "file",
      mode,
      ...(typeFlag === "2" ? { target } : {}),
      ...(typeFlag === "0" || typeFlag === "\0"
        ? { size: entrySize, content: Buffer.from(content) }
        : {}),
    });
    if (entries.length > LIMITS.entries) fail("entry count limit exceeded");
  }
  if (pendingPax !== undefined) fail("PAX header has no following entry");
  if (zeroBlocks !== 2) fail("archive is missing two zero terminator blocks");
  if (!tarBuffer.subarray(offset).every((byte) => byte === 0))
    fail("archive has trailing non-zero data");
  return entries;
}

function exactKeys(object, keys, label) {
  if (object === null || typeof object !== "object" || Array.isArray(object))
    fail(`${label} is not an object`);
  const actual = Object.keys(object).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    fail(`${label} has unexpected fields`);
  }
}

function validateManifestEntry(entry, previousPath) {
  if (entry?.type === "file")
    exactKeys(
      entry,
      ["path", "type", "mode", "size", "sha256"],
      `manifest entry ${entry?.path}`,
    );
  else if (entry?.type === "directory")
    exactKeys(entry, ["path", "type", "mode"], `manifest entry ${entry?.path}`);
  else if (entry?.type === "symlink")
    exactKeys(
      entry,
      ["path", "type", "target"],
      `manifest entry ${entry?.path}`,
    );
  else fail("manifest contains an unsupported entry type");
  validatePath(entry.path, "manifest path");
  if (
    previousPath !== undefined &&
    Buffer.from(previousPath).compare(Buffer.from(entry.path)) >= 0
  ) {
    fail("manifest entries are not strictly bytewise sorted");
  }
  if (
    entry.type !== "symlink" &&
    (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777)
  )
    fail(`invalid manifest mode: ${entry.path}`);
  if (entry.type === "file") {
    if (
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      entry.size > LIMITS.fileBytes
    )
      fail(`invalid manifest size: ${entry.path}`);
    if (!SHA256.test(entry.sha256))
      fail(`invalid manifest SHA-256: ${entry.path}`);
  }
  if (entry.type === "symlink")
    validateLinkTarget(
      entry.target,
      `manifest symlink target for ${entry.path}`,
    );
}

function validateProductPath(product, entry) {
  if (entry.path === LICENSE_ASSET) {
    if (
      entry.type !== "file" ||
      entry.mode !== 0o644 ||
      entry.sha256 !== LICENSE_SHA256
    )
      fail(`${LICENSE_ASSET} does not match the Apache License 2.0 text`);
    return;
  }
  if (product === "skills") {
    const allowed = new Map(
      SKILL_NAMES.flatMap((name) => [
        [name, "directory"],
        [`${name}/SKILL.md`, "file"],
      ]),
    );
    if (
      allowed.get(entry.path) !== entry.type ||
      entry.mode !== (entry.type === "directory" ? 0o755 : 0o644)
    ) {
      fail(`Skills entry is outside the fixed allowlist: ${entry.path}`);
    }
    return;
  }
  if (
    entry.path !== "package" &&
    entry.path !== "package/package.json" &&
    entry.path !== "package/dist" &&
    entry.path !== "package/node_modules" &&
    !entry.path.startsWith("package/dist/") &&
    !entry.path.startsWith("package/node_modules/")
  )
    fail(`CLI entry is outside the runtime allowlist: ${entry.path}`);
  for (const segment of entry.path.split("/")) {
    if (
      [
        ".bin",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        ".modules.yaml",
        ".package-map.json",
        ".pnpm-workspace-state-v1.json",
        "lock.yaml",
      ].includes(segment)
    ) {
      fail(`CLI entry contains removed workspace metadata: ${entry.path}`);
    }
  }
  const executable =
    entry.type === "file" && entry.path === "package/dist/main.js";
  const expectedMode = entry.type === "directory" ? 0o755 : executable ? 0o755 : 0o644;
  if (entry.type !== "symlink" && entry.mode !== expectedMode)
    fail(`non-canonical mode for ${entry.path}`);
  if (entry.type === "file" && entry.path.endsWith(".node"))
    fail(`native addon is forbidden: ${entry.path}`);
  if (
    entry.type === "file" &&
    (/\.d\.(?:c|m)?ts$/u.test(entry.path) || entry.path.endsWith(".map"))
  )
    fail(`development-only file is forbidden: ${entry.path}`);
  if (
    entry.path
      .split("/")
      .some((segment) => ["test", "tests", "__tests__"].includes(segment))
  )
    fail(`test-only tree is forbidden: ${entry.path}`);
}

function resolveSymlink(entry, entriesByPath, visiting) {
  if (visiting.has(entry.path)) fail(`cyclic symlink: ${entry.path}`);
  visiting.add(entry.path);
  const parent = path.posix.dirname(entry.path);
  const resolved = path.posix.normalize(
    path.posix.join(parent === "." ? "" : parent, entry.target),
  );
  if (
    resolved === ".." ||
    resolved.startsWith("../") ||
    path.posix.isAbsolute(resolved)
  )
    fail(`escaping symlink: ${entry.path}`);
  const targetEntry = entriesByPath.get(resolved);
  if (targetEntry === undefined)
    fail(`symlink target is absent from manifest: ${entry.path}`);
  if (targetEntry.type === "symlink")
    resolveSymlink(targetEntry, entriesByPath, visiting);
  visiting.delete(entry.path);
}

export function validateParsedArchive(entries, product) {
  const root = ARCHIVE_ROOTS[product];
  if (root === undefined) fail(`unknown product: ${product}`);
  for (let index = 1; index < entries.length; index += 1) {
    if (
      Buffer.from(entries[index - 1].path).compare(
        Buffer.from(entries[index].path),
      ) >= 0
    )
      fail("archive entries are not strictly bytewise sorted");
  }
  const rootEntry = entries.find((entry) => entry.path === root);
  if (rootEntry?.type !== "directory" || rootEntry.mode !== 0o755)
    fail(`missing canonical ${root}/ root directory`);
  if (
    entries.some(
      (entry) => entry.path !== root && !entry.path.startsWith(`${root}/`),
    )
  )
    fail("archive contains content outside its single root");
  const manifestTarEntry = entries.find(
    (entry) => entry.path === `${root}/manifest.json`,
  );
  if (manifestTarEntry?.type !== "file" || manifestTarEntry.mode !== 0o644)
    fail("missing canonical manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(decode(manifestTarEntry.content, "manifest.json"));
  } catch (error) {
    if (error instanceof SyntaxError) fail("manifest.json is not valid JSON");
    throw error;
  }
  exactKeys(
    manifest,
    ["schemaVersion", "product", "version", "entries"],
    "manifest",
  );
  if (
    manifest.schemaVersion !== ARCHIVE_SCHEMA_VERSION ||
    manifest.product !== product ||
    !STABLE_VERSION_PATTERN.test(manifest.version) ||
    !Array.isArray(manifest.entries)
  ) {
    fail("manifest identity is invalid");
  }
  let previousPath;
  for (const entry of manifest.entries) {
    validateManifestEntry(entry, previousPath);
    validateProductPath(product, entry);
    previousPath = entry.path;
  }
  if (!manifest.entries.some((entry) => entry.path === LICENSE_ASSET))
    fail(`${LICENSE_ASSET} is missing from the ${product} archive`);
  const actualPayload = entries
    .filter(
      (entry) => entry.path !== root && entry.path !== `${root}/manifest.json`,
    )
    .map((entry) => ({ ...entry, path: entry.path.slice(root.length + 1) }));
  if (actualPayload.length !== manifest.entries.length)
    fail("manifest entry count does not match archive");
  const byRelativePath = new Map(
    actualPayload.map((entry) => [entry.path, entry]),
  );
  const manifestByPath = new Map(
    manifest.entries.map((entry) => [entry.path, entry]),
  );
  for (const entry of manifest.entries) {
    const parent = path.posix.dirname(entry.path);
    if (parent !== "." && manifestByPath.get(parent)?.type !== "directory")
      fail(`manifest parent directory is absent: ${entry.path}`);
  }
  for (const expected of manifest.entries) {
    const actual = byRelativePath.get(expected.path);
    if (
      actual === undefined ||
      actual.type !== expected.type ||
      (expected.type !== "symlink" && actual.mode !== expected.mode) ||
      (expected.type === "symlink" && actual.mode !== 0o777)
    ) {
      if (expected.path === LICENSE_ASSET)
        fail(`${LICENSE_ASSET} does not match the Apache License 2.0 text`);
      fail(`manifest mismatch: ${expected.path}`);
    }
    if (expected.type === "file") {
      const digest =
        actual.sha256 ??
        createHash("sha256").update(actual.content).digest("hex");
      if (actual.size !== expected.size || digest !== expected.sha256) {
        if (expected.path === LICENSE_ASSET)
          fail(`${LICENSE_ASSET} does not match the Apache License 2.0 text`);
        fail(`file identity mismatch: ${expected.path}`);
      }
      const magic =
        actual.magic ?? actual.content.subarray(0, 4).toString("hex");
      if (
        magic === "7f454c46" ||
        ["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe"].includes(
          magic,
        )
      )
        fail(`native executable is forbidden: ${expected.path}`);
    } else if (expected.type === "symlink" && actual.target !== expected.target)
      fail(`symlink identity mismatch: ${expected.path}`);
  }
  if (product === "cli") {
    for (const required of [
      "package",
      "package/package.json",
      "package/dist",
      "package/dist/main.js",
      "package/node_modules",
    ]) {
      if (!manifestByPath.has(required))
        fail(`CLI manifest is missing required entry: ${required}`);
    }
  } else {
    for (const required of SKILL_NAMES.flatMap((name) => [
      name,
      `${name}/SKILL.md`,
    ])) {
      if (!manifestByPath.has(required))
        fail(`Skills manifest is missing required entry: ${required}`);
    }
  }
  for (const entry of manifest.entries)
    if (entry.type === "symlink")
      resolveSymlink(entry, manifestByPath, new Set());
  return {
    root,
    manifest,
    manifestIdentity: {
      size: manifestTarEntry.size,
      sha256: createHash("sha256")
        .update(manifestTarEntry.content)
        .digest("hex"),
    },
  };
}

export async function readAndValidateArchive(archivePath, product) {
  const archiveStats = await lstat(archivePath);
  if (!archiveStats.isFile() || archiveStats.isSymbolicLink())
    fail("archive input must be a regular file");
  if (archiveStats.size > LIMITS.compressedBytes)
    fail("compressed size limit exceeded");
  const entries = await scanTarGzip(archivePath, {
    manifestPath: `${ARCHIVE_ROOTS[product]}/manifest.json`,
  });
  const identity = validateParsedArchive(entries, product);
  return {
    ...identity,
    entries,
    archivePath,
    archiveIdentity: {
      dev: archiveStats.dev,
      ino: archiveStats.ino,
      size: archiveStats.size,
      mtimeMs: archiveStats.mtimeMs,
    },
  };
}

async function assertEmptyExtractionTarget(extractTo) {
  await mkdir(extractTo, { recursive: true, mode: 0o700 });
  const targetStats = await lstat(extractTo);
  if (!targetStats.isDirectory() || targetStats.isSymbolicLink())
    fail("extraction target must be a real directory");
  if ((await readdir(extractTo)).length !== 0)
    fail("extraction target must be empty");
  await chmod(extractTo, 0o700);
}

export async function extractValidatedArchive(validated, extractTo) {
  await assertEmptyExtractionTarget(extractTo);
  if (validated.archivePath === undefined)
    fail("streaming extraction requires an archive path");
  const before = await lstat(validated.archivePath);
  const expectedIdentity = validated.archiveIdentity;
  if (
    before.dev !== expectedIdentity.dev ||
    before.ino !== expectedIdentity.ino ||
    before.size !== expectedIdentity.size ||
    before.mtimeMs !== expectedIdentity.mtimeMs
  )
    fail("archive changed after preflight validation");
  const extractedEntries = await scanTarGzip(validated.archivePath, {
    manifestPath: `${validated.root}/manifest.json`,
    visitor: {
      async start(entry, index) {
        const expected = validated.entries[index];
        if (
          expected === undefined ||
          expected.path !== entry.path ||
          expected.type !== entry.type ||
          expected.mode !== entry.mode ||
          expected.size !== entry.size ||
          expected.target !== entry.target
        )
          fail("archive changed after preflight validation");
        const destination = path.join(extractTo, ...entry.path.split("/"));
        if (entry.type === "directory") {
          await mkdir(destination, { mode: entry.mode });
          await chmod(destination, entry.mode);
          return undefined;
        }
        if (entry.type === "symlink") {
          await symlink(entry.target, destination);
          return undefined;
        }
        const handle = await open(destination, "wx", entry.mode);
        return {
          write: (chunk) => handle.writeFile(chunk),
          async end() {
            await handle.sync();
            await handle.close();
            await chmod(destination, entry.mode);
          },
          async abort() {
            await handle.close().catch(() => undefined);
          },
        };
      },
    },
  });
  if (
    extractedEntries.length !== validated.entries.length ||
    extractedEntries.some(
      (entry, index) => entry.sha256 !== validated.entries[index].sha256,
    )
  )
    fail("archive changed after preflight validation");
  const after = await lstat(validated.archivePath);
  if (
    after.dev !== expectedIdentity.dev ||
    after.ino !== expectedIdentity.ino ||
    after.size !== expectedIdentity.size ||
    after.mtimeMs !== expectedIdentity.mtimeMs
  )
    fail("archive changed during extraction");
  await validateExtractedArchive({
    extractTo,
    product: validated.manifest.product,
    manifest: validated.manifest,
    manifestIdentity: validated.manifestIdentity,
  });
}

export async function validateExtractedArchive({
  extractTo,
  product,
  manifest,
  manifestIdentity,
}) {
  const root = ARCHIVE_ROOTS[product];
  const rootPath = path.join(extractTo, root);
  const rootRealPath = await realpath(rootPath);
  const expected = new Map([
    ["manifest.json", { type: "file", mode: 0o644, ...manifestIdentity }],
    ...manifest.entries.map((entry) => [entry.path, entry]),
  ]);
  const actual = new Map();
  async function walk(directory, relative = "") {
    const names = await readdir(directory);
    for (const name of names) {
      const childRelative = relative ? `${relative}/${name}` : name;
      const child = path.join(directory, name);
      const childStats = await lstat(child);
      const type = childStats.isDirectory()
        ? "directory"
        : childStats.isFile()
          ? "file"
          : childStats.isSymbolicLink()
            ? "symlink"
            : "other";
      actual.set(childRelative, {
        type,
        stats: childStats,
        absolutePath: child,
      });
      if (type === "directory") await walk(child, childRelative);
    }
  }
  await walk(rootPath);
  if (actual.size !== expected.size)
    fail("extracted tree entry count mismatch");
  for (const [relative, expectedEntry] of expected) {
    const item = actual.get(relative);
    if (
      item?.type !== expectedEntry.type ||
      (item.type !== "symlink" &&
        (item.stats.mode & 0o777) !== expectedEntry.mode)
    )
      fail(`extracted identity mismatch: ${relative}`);
    if (item.type === "file") {
      const identity = await digestFile(item.absolutePath);
      if (
        identity.size !== expectedEntry.size ||
        identity.sha256 !== expectedEntry.sha256
      )
        fail(`extracted file mismatch: ${relative}`);
    }
    if (item.type === "symlink") {
      if ((await readlink(item.absolutePath)) !== expectedEntry.target)
        fail(`extracted symlink mismatch: ${relative}`);
      const resolved = await realpath(item.absolutePath);
      if (
        resolved !== rootRealPath &&
        !resolved.startsWith(`${rootRealPath}${path.sep}`)
      )
        fail(`extracted symlink escapes root: ${relative}`);
    }
  }
}

async function digestFile(filePath) {
  const digest = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(filePath, {
    highWaterMark: 64 * 1024,
  })) {
    digest.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: digest.digest("hex") };
}

export async function verifyArchive({ archivePath, product, extractTo }) {
  const validated = await readAndValidateArchive(archivePath, product);
  if (extractTo !== undefined)
    await extractValidatedArchive(validated, extractTo);
  return validated.manifest;
}

function usage() {
  return "Usage: node archive-policy.mjs verify --archive FILE --product cli|skills [--extract-to DIR]\n";
}

async function main(argv) {
  if (argv[0] !== "verify") throw new Error(usage().trim());
  const values = {};
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (
      !new Set(["--archive", "--product", "--extract-to"]).has(flag) ||
      value === undefined ||
      Object.hasOwn(values, flag)
    )
      throw new Error(usage().trim());
    values[flag] = value;
  }
  if (
    values["--archive"] === undefined ||
    !["cli", "skills"].includes(values["--product"])
  )
    throw new Error(usage().trim());
  const manifest = await verifyArchive({
    archivePath: values["--archive"],
    product: values["--product"],
    extractTo: values["--extract-to"],
  });
  process.stdout.write(
    `${JSON.stringify({ ok: true, product: manifest.product, version: manifest.version })}\n`,
  );
}

async function isDirectInvocation() {
  if (process.argv[1] === undefined) return false;
  try {
    const [invokedPath, modulePath] = await Promise.all([
      realpath(process.argv[1]),
      realpath(new URL(import.meta.url)),
    ]);
    return invokedPath === modulePath;
  } catch {
    return false;
  }
}

if (await isDirectInvocation()) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
