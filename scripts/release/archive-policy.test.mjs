import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, gunzipSync, gzipSync } from "node:zlib";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createDeterministicArchive } from "./build-assets.mjs";
import {
  ARCHIVE_SCHEMA_VERSION,
  createArchiveManifest,
  serializeArchiveManifest,
} from "./archive-manifest.mjs";
import {
  ARCHIVE_LIMITS,
  ARCHIVE_ROOTS,
  SKILL_NAMES,
} from "./distribution-contract.mjs";
import {
  parseTarBuffer,
  validateParsedArchive,
  verifyArchive,
} from "./archive-policy.mjs";

const execFileAsync = promisify(execFile);
const licenseBytes = readFileSync(new URL("../../LICENSE", import.meta.url));

function field(header, offset, length, value) {
  Buffer.from(value).copy(header, offset, 0, length);
}

function header(
  name,
  { type = "0", mode = 0o644, content = Buffer.alloc(0), target = "" } = {},
) {
  const result = Buffer.alloc(512);
  field(result, 0, 100, name);
  field(result, 100, 8, `${mode.toString(8).padStart(7, "0")}\0`);
  field(result, 108, 8, "0000000\0");
  field(result, 116, 8, "0000000\0");
  field(result, 124, 12, `${content.length.toString(8).padStart(11, "0")}\0`);
  field(result, 136, 12, "00000000000\0");
  result.fill(0x20, 148, 156);
  result[156] = type.charCodeAt(0);
  field(result, 157, 100, target);
  field(result, 257, 6, "ustar\0");
  field(result, 263, 2, "00");
  let sum = 0;
  for (const byte of result) sum += byte;
  field(result, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return result;
}

function tar(entries, ending = Buffer.alloc(1024)) {
  const parts = [];
  for (const entry of entries) {
    const content = entry.content ?? Buffer.alloc(0);
    parts.push(header(entry.name, { ...entry, content }), content);
    if (content.length % 512 !== 0)
      parts.push(Buffer.alloc(512 - (content.length % 512)));
  }
  parts.push(ending);
  return Buffer.concat(parts);
}

function cliParsedEntries(
  extraEntries,
  { schemaVersion = ARCHIVE_SCHEMA_VERSION, version = "1.2.3" } = {},
) {
  const file = (entryPath, content, mode = 0o644) => ({
    path: entryPath,
    type: "file",
    mode,
    size: content.length,
    content,
  });
  const payload = [
    file("LICENSE", licenseBytes),
    { path: "package", type: "directory", mode: 0o755 },
    { path: "package/dist", type: "directory", mode: 0o755 },
    file("package/dist/main.js", Buffer.from("#!/usr/bin/env node\n"), 0o755),
    { path: "package/node_modules", type: "directory", mode: 0o755 },
    file("package/package.json", Buffer.from('{"version":"1.2.3"}\n')),
    ...extraEntries,
  ].sort((left, right) =>
    Buffer.from(left.path).compare(Buffer.from(right.path)),
  );
  const manifestEntries = payload.map((entry) => ({
    path: entry.path,
    type: entry.type,
    ...(entry.type !== "symlink" ? { mode: entry.mode } : {}),
    ...(entry.type === "file"
      ? {
          size: entry.size,
          sha256: createHash("sha256").update(entry.content).digest("hex"),
        }
      : {}),
    ...(entry.type === "symlink" ? { target: entry.target } : {}),
  }));
  const manifest = Buffer.from(
    `${JSON.stringify({ schemaVersion, product: "cli", version, entries: manifestEntries })}\n`,
  );
  return [
    { path: ARCHIVE_ROOTS.cli, type: "directory", mode: 0o755 },
    file(`${ARCHIVE_ROOTS.cli}/manifest.json`, manifest),
    ...payload.map((entry) => ({
      ...entry,
      path: `${ARCHIVE_ROOTS.cli}/${entry.path}`,
    })),
  ].sort((left, right) =>
    Buffer.from(left.path).compare(Buffer.from(right.path)),
  );
}

function skillsParsedEntries({
  includeLicense = true,
  actualLicenseBytes = licenseBytes,
  manifestLicenseBytes = actualLicenseBytes,
  actualLicenseMode = 0o644,
  manifestLicenseMode = actualLicenseMode,
} = {}) {
  const file = (entryPath, content, mode = 0o644) => ({
    path: entryPath,
    type: "file",
    mode,
    size: content.length,
    content,
  });
  const payload = [
    ...(includeLicense
      ? [file("LICENSE", actualLicenseBytes, actualLicenseMode)]
      : []),
    ...SKILL_NAMES.flatMap((name) => [
      { path: name, type: "directory", mode: 0o755 },
      file(`${name}/SKILL.md`, Buffer.from(`---\nname: ${name}\n---\n`)),
    ]),
  ].sort((left, right) =>
    Buffer.from(left.path).compare(Buffer.from(right.path)),
  );
  const manifestEntries = payload.map((entry) => {
    const manifestContent =
      entry.path === "LICENSE" ? manifestLicenseBytes : entry.content;
    return {
      path: entry.path,
      type: entry.type,
      mode: entry.path === "LICENSE" ? manifestLicenseMode : entry.mode,
      ...(entry.type === "file"
        ? {
            size: manifestContent.length,
            sha256: createHash("sha256").update(manifestContent).digest("hex"),
          }
        : {}),
    };
  });
  const manifest = Buffer.from(
    `${JSON.stringify({ schemaVersion: ARCHIVE_SCHEMA_VERSION, product: "skills", version: "1.2.3", entries: manifestEntries })}\n`,
  );
  return [
    { path: ARCHIVE_ROOTS.skills, type: "directory", mode: 0o755 },
    file(`${ARCHIVE_ROOTS.skills}/manifest.json`, manifest),
    ...payload.map((entry) => ({
      ...entry,
      path: `${ARCHIVE_ROOTS.skills}/${entry.path}`,
    })),
  ].sort((left, right) =>
    Buffer.from(left.path).compare(Buffer.from(right.path)),
  );
}

function mutateManifest(entries, mutate) {
  const result = entries.map((entry) => ({ ...entry }));
  const manifestEntry = result.find((entry) =>
    entry.path.endsWith("/manifest.json"),
  );
  assert.ok(manifestEntry);
  const manifest = JSON.parse(manifestEntry.content.toString("utf8"));
  mutate(manifest);
  manifestEntry.content = Buffer.from(`${JSON.stringify(manifest)}\n`);
  manifestEntry.size = manifestEntry.content.length;
  return result;
}

test("archive identity follows the canonical schema and stable version contract", () => {
  assert.doesNotThrow(() => validateParsedArchive(cliParsedEntries([]), "cli"));
  assert.throws(
    () =>
      validateParsedArchive(
        cliParsedEntries([], { schemaVersion: ARCHIVE_SCHEMA_VERSION + 1 }),
        "cli",
      ),
    /manifest identity is invalid/u,
  );
  assert.throws(
    () =>
      validateParsedArchive(cliParsedEntries([], { version: "01.2.3" }), "cli"),
    /manifest identity is invalid/u,
  );
});

test("raw tar policy rejects absolute paths, traversal, duplicate paths, special entries, hard links, and trailing bytes", () => {
  assert.throws(
    () => parseTarBuffer(tar([{ name: "/absolute" }])),
    /safe relative POSIX path/u,
  );
  assert.throws(
    () => parseTarBuffer(tar([{ name: "../escape" }])),
    /forbidden segment/u,
  );
  assert.throws(
    () => parseTarBuffer(tar([{ name: "same" }, { name: "same" }])),
    /duplicate path/u,
  );
  assert.throws(
    () => parseTarBuffer(tar([{ name: "hard", type: "1", target: "other" }])),
    /unsupported tar entry type/u,
  );
  assert.throws(
    () => parseTarBuffer(tar([{ name: "device", type: "3" }])),
    /unsupported tar entry type/u,
  );
  assert.throws(
    () =>
      parseTarBuffer(
        tar(
          [{ name: "ok" }],
          Buffer.concat([Buffer.alloc(1024), Buffer.from("bad")]),
        ),
      ),
    /trailing non-zero/u,
  );
});

test("manifest policy rejects missing or extra rows and every file identity mismatch", () => {
  const base = cliParsedEntries([]);
  assert.throws(
    () =>
      validateParsedArchive(
        mutateManifest(base, (manifest) => {
          manifest.entries = manifest.entries.filter(
            (entry) => entry.path !== "package/package.json",
          );
        }),
        "cli",
      ),
    /manifest entry count does not match archive/u,
  );
  assert.throws(
    () =>
      validateParsedArchive(
        mutateManifest(base, (manifest) => {
          const content = Buffer.from("ghost\n");
          manifest.entries.push({
            path: "package/dist/ghost.js",
            type: "file",
            mode: 0o644,
            size: content.length,
            sha256: createHash("sha256").update(content).digest("hex"),
          });
          manifest.entries.sort((left, right) =>
            Buffer.from(left.path).compare(Buffer.from(right.path)),
          );
        }),
        "cli",
      ),
    /manifest entry count does not match archive/u,
  );
  for (const [fieldName, value, expectedError] of [
    ["sha256", "0".repeat(64), /file identity mismatch/u],
    ["size", 999, /file identity mismatch/u],
    ["mode", 0o644, /non-canonical mode|manifest mismatch/u],
  ]) {
    assert.throws(
      () =>
        validateParsedArchive(
          mutateManifest(base, (manifest) => {
            const entry = manifest.entries.find(
              (candidate) => candidate.path === "package/dist/main.js",
            );
            entry[fieldName] = value;
          }),
          "cli",
        ),
      expectedError,
      `mutating ${fieldName} must fail validation`,
    );
  }
});

test("both distribution archives require the unmodified Apache License 2.0 text", () => {
  const withoutLicense = cliParsedEntries([]).filter(
    (entry) => !entry.path.endsWith("/LICENSE"),
  );
  const manifestEntry = withoutLicense.find((entry) =>
    entry.path.endsWith("/manifest.json"),
  );
  const manifest = JSON.parse(manifestEntry.content.toString("utf8"));
  manifest.entries = manifest.entries.filter(
    (entry) => entry.path !== "LICENSE",
  );
  manifestEntry.content = Buffer.from(`${JSON.stringify(manifest)}\n`);
  manifestEntry.size = manifestEntry.content.length;
  assert.throws(
    () => validateParsedArchive(withoutLicense, "cli"),
    /LICENSE is missing/u,
  );

  assert.throws(
    () =>
      validateParsedArchive(
        mutateManifest(cliParsedEntries([]), (candidate) => {
          const license = candidate.entries.find(
            (entry) => entry.path === "LICENSE",
          );
          license.sha256 = "0".repeat(64);
        }),
        "cli",
      ),
    /does not match the Apache License 2\.0 text/u,
  );
});

test("Skills archive reports every LICENSE identity failure at the license boundary", () => {
  const cases = [
    {
      label: "missing LICENSE",
      entries: skillsParsedEntries({ includeLicense: false }),
      expected: /LICENSE is missing from the skills archive/u,
    },
    {
      label: "modified LICENSE manifest hash",
      entries: mutateManifest(skillsParsedEntries(), (manifest) => {
        manifest.entries.find((entry) => entry.path === "LICENSE").sha256 =
          "0".repeat(64);
      }),
      expected: /LICENSE does not match the Apache License 2\.0 text/u,
    },
    {
      label: "modified LICENSE bytes",
      entries: skillsParsedEntries({
        actualLicenseBytes: Buffer.from("modified license\n"),
        manifestLicenseBytes: licenseBytes,
      }),
      expected: /LICENSE does not match the Apache License 2\.0 text/u,
    },
    {
      label: "wrong LICENSE mode",
      entries: skillsParsedEntries({
        actualLicenseMode: 0o600,
        manifestLicenseMode: 0o644,
      }),
      expected: /LICENSE does not match the Apache License 2\.0 text/u,
    },
  ];
  for (const { label, entries, expected } of cases) {
    assert.throws(
      () => validateParsedArchive(entries, "skills"),
      expected,
      label,
    );
  }
});

test("streaming validation rejects a gzip payload beyond the decompression limit", async () => {
  const temporary = await mkdtemp(
    path.join(tmpdir(), "openpage-archive-limit-"),
  );
  try {
    const archive = path.join(temporary, "oversized.tar.gz");
    const chunk = Buffer.alloc(1024 * 1024);
    async function* oversizedZeros() {
      const count =
        Math.floor(ARCHIVE_LIMITS.uncompressedBytes / chunk.length) + 1;
      for (let index = 0; index < count; index += 1) yield chunk;
    }
    await pipeline(
      Readable.from(oversizedZeros()),
      createGzip({ level: 1 }),
      createWriteStream(archive),
    );
    await assert.rejects(
      verifyArchive({ archivePath: archive, product: "cli" }),
      /uncompressed size limit exceeded/u,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("raw tar policy honors safe PAX paths but rejects unsupported metadata", () => {
  const record = (key, value) => {
    const body = `${key}=${value}\n`;
    let length = Buffer.byteLength(body) + 2;
    while (length !== Buffer.byteLength(body) + String(length).length + 1)
      length = Buffer.byteLength(body) + String(length).length + 1;
    return Buffer.from(`${length} ${body}`);
  };
  assert.throws(
    () =>
      parseTarBuffer(
        tar([
          { name: "pax", type: "x", content: record("path", "../escape") },
          { name: "ignored" },
        ]),
      ),
    /forbidden segment/u,
  );
  assert.throws(
    () =>
      parseTarBuffer(
        tar([
          { name: "pax", type: "x", content: record("uid", "1") },
          { name: "ignored" },
        ]),
      ),
    /unsupported PAX key/u,
  );
});

test("validator invoked through a symlink still executes its security checks", async () => {
  const temporary = await mkdtemp(
    path.join(tmpdir(), "openpage-validator-link-"),
  );
  try {
    const linkedValidator = path.join(temporary, "validator.mjs");
    const invalidArchive = path.join(temporary, "invalid.tar.gz");
    await symlink(
      fileURLToPath(new URL("./archive-policy.mjs", import.meta.url)),
      linkedValidator,
    );
    await writeFile(invalidArchive, "not gzip");
    await assert.rejects(
      execFileAsync(process.execPath, [
        linkedValidator,
        "verify",
        "--archive",
        invalidArchive,
        "--product",
        "cli",
      ]),
      (error) =>
        error.code !== 0 && /gzip decompression failed/u.test(error.stderr),
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("CLI archive rejects escaping and cyclic symlinks before extraction", () => {
  assert.throws(
    () =>
      validateParsedArchive(
        cliParsedEntries([
          {
            path: "package/node_modules/escape",
            type: "symlink",
            mode: 0o777,
            target: "../../../outside",
          },
        ]),
        "cli",
      ),
    /escaping symlink/u,
  );
  assert.throws(
    () =>
      validateParsedArchive(
        cliParsedEntries([
          {
            path: "package/node_modules/first",
            type: "symlink",
            mode: 0o777,
            target: "second",
          },
          {
            path: "package/node_modules/second",
            type: "symlink",
            mode: 0o777,
            target: "first",
          },
        ]),
        "cli",
      ),
    /cyclic symlink/u,
  );
});

test("symlink manifest identity is target-only while tar mode stays canonical", () => {
  const valid = cliParsedEntries([
    {
      path: "package/node_modules/runtime-link",
      type: "symlink",
      mode: 0o777,
      target: "../dist",
    },
  ]);
  assert.doesNotThrow(() => validateParsedArchive(valid, "cli"));
  assert.throws(
    () =>
      validateParsedArchive(
        mutateManifest(valid, (manifest) => {
          manifest.entries.find((entry) => entry.type === "symlink").mode = 0o777;
        }),
        "cli",
      ),
    /unexpected fields/u,
  );
  assert.throws(
    () =>
      validateParsedArchive(
        valid.map((entry) =>
          entry.type === "symlink" ? { ...entry, mode: 0o755 } : entry,
        ),
        "cli",
      ),
    /manifest mismatch/u,
  );
  assert.throws(
    () =>
      validateParsedArchive(
        mutateManifest(valid, (manifest) => {
          manifest.entries.find((entry) => entry.type === "symlink").target = "../package.json";
        }),
        "cli",
      ),
    /symlink identity mismatch/u,
  );
});

test("Skills archive round trip validates manifest, modes, hashes, and extraction", async () => {
  const temporary = await mkdtemp(
    path.join(tmpdir(), "openpage-archive-policy-"),
  );
  try {
    const source = path.join(temporary, "source");
    for (const skill of SKILL_NAMES) {
      await mkdir(path.join(source, skill), { recursive: true, mode: 0o755 });
      await chmod(path.join(source, skill), 0o755);
      await writeFile(
        path.join(source, skill, "SKILL.md"),
        `---\nname: ${skill}\n---\n`,
        { mode: 0o644 },
      );
      await chmod(path.join(source, skill, "SKILL.md"), 0o644);
    }
    await writeFile(path.join(source, "LICENSE"), licenseBytes, {
      mode: 0o644,
    });
    const entries = [
      {
        path: "LICENSE",
        type: "file",
        mode: 0o644,
        size: licenseBytes.length,
        sha256: createHash("sha256").update(licenseBytes).digest("hex"),
      },
    ];
    for (const skill of SKILL_NAMES) {
      const bytes = await readFile(path.join(source, skill, "SKILL.md"));
      entries.push({ path: skill, type: "directory", mode: 0o755 });
      entries.push({
        path: `${skill}/SKILL.md`,
        type: "file",
        mode: 0o644,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
    entries.sort((left, right) =>
      Buffer.from(left.path).compare(Buffer.from(right.path)),
    );
    await writeFile(
      path.join(source, "manifest.json"),
      `${JSON.stringify({ schemaVersion: ARCHIVE_SCHEMA_VERSION, product: "skills", version: "1.2.3", entries }, null, 2)}\n`,
      { mode: 0o644 },
    );
    await chmod(path.join(source, "manifest.json"), 0o644);
    const archive = path.join(temporary, "skills.tar.gz");
    await createDeterministicArchive({
      sourceDirectory: source,
      rootName: ARCHIVE_ROOTS.skills,
      outputPath: archive,
      epoch: 0,
    });
    const manifest = await verifyArchive({
      archivePath: archive,
      product: "skills",
      extractTo: path.join(temporary, "extract"),
    });
    assert.equal(manifest.version, "1.2.3");

    const paddedArchive = path.join(temporary, "skills-padded.tar.gz");
    await writeFile(
      paddedArchive,
      gzipSync(
        Buffer.concat([
          gunzipSync(await readFile(archive)),
          Buffer.alloc(8 * 1024 * 1024),
        ]),
      ),
    );
    assert.equal(
      (await verifyArchive({ archivePath: paddedArchive, product: "skills" }))
        .version,
      "1.2.3",
    );

    const damaged = gzipSync(
      tar([
        { name: ARCHIVE_ROOTS.skills, type: "5", mode: 0o755 },
        {
          name: `${ARCHIVE_ROOTS.skills}/LICENSE`,
          content: licenseBytes,
        },
        {
          name: `${ARCHIVE_ROOTS.skills}/manifest.json`,
          content: Buffer.from(
            `${JSON.stringify({ schemaVersion: ARCHIVE_SCHEMA_VERSION, product: "skills", version: "1.2.3", entries: [{ path: "LICENSE", type: "file", mode: 0o644, size: licenseBytes.length, sha256: createHash("sha256").update(licenseBytes).digest("hex") }] })}\n`,
          ),
        },
      ]),
    );
    await writeFile(path.join(temporary, "damaged.tar.gz"), damaged);
    await assert.rejects(
      verifyArchive({
        archivePath: path.join(temporary, "damaged.tar.gz"),
        product: "skills",
      }),
      /missing required entry/u,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("streaming validation stays within a bounded RSS for a near-limit file", async () => {
  const temporary = await mkdtemp(
    path.join(tmpdir(), "openpage-archive-memory-"),
  );
  try {
    const source = path.join(temporary, "source");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "LICENSE"), licenseBytes, {
      mode: 0o644,
    });
    await mkdir(path.join(source, "package", "dist"), { recursive: true });
    await mkdir(path.join(source, "package", "node_modules"));
    await writeFile(
      path.join(source, "package", "package.json"),
      '{"name":"probe","version":"1.2.3"}\n',
    );
    await writeFile(
      path.join(source, "package", "dist", "main.js"),
      "#!/usr/bin/env node\n",
    );
    await chmod(path.join(source, "package", "dist", "main.js"), 0o755);
    const large = await open(
      path.join(source, "package", "node_modules", "large.data"),
      "w",
    );
    await large.truncate(80 * 1024 * 1024);
    await large.close();
    const manifest = await createArchiveManifest({
      rootDirectory: source,
      product: "cli",
      version: "1.2.3",
    });
    await writeFile(
      path.join(source, "manifest.json"),
      serializeArchiveManifest(manifest),
    );
    const archive = path.join(temporary, "near-limit.tar.gz");
    await createDeterministicArchive({
      sourceDirectory: source,
      rootName: ARCHIVE_ROOTS.cli,
      outputPath: archive,
      epoch: 0,
    });
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--expose-gc",
        "--max-old-space-size=32",
        fileURLToPath(new URL("./archive-memory-probe.mjs", import.meta.url)),
        archive,
        "cli",
      ],
      { encoding: "utf8", maxBuffer: 1024 * 1024 },
    );
    const memory = JSON.parse(stdout);
    assert.ok(
      memory.rss < 150 * 1024 * 1024,
      `streaming validator RSS ${memory.rss} exceeded 150 MiB`,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
