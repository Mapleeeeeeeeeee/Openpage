import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ARCHIVE_ASSETS,
  ASSET_SIZE_LIMITS,
  CHECKSUMS_ASSET,
  CHECKSUM_TARGETS,
  INSTALLER_ASSET,
  LICENSE_ASSET,
} from "./distribution-contract.mjs";
import { parseChecksums, verifyReleaseAssets } from "./verify-assets.mjs";

const hash = "a".repeat(64);
const valid =
  CHECKSUM_TARGETS.map((name) => `${hash}  ${name}`).join("\n") + "\n";

async function writeChecksumCompleteFixture(directory, licenseBytes) {
  const bytes = new Map([
    [LICENSE_ASSET, licenseBytes],
    [INSTALLER_ASSET, Buffer.from("#!/bin/sh\n")],
    [ARCHIVE_ASSETS.cli, Buffer.from("cli fixture")],
    [ARCHIVE_ASSETS.skills, Buffer.from("skills fixture")],
  ]);
  for (const [name, content] of bytes)
    await writeFile(path.join(directory, name), content);
  await chmod(path.join(directory, INSTALLER_ASSET), 0o755);
  await writeFile(
    path.join(directory, CHECKSUMS_ASSET),
    `${CHECKSUM_TARGETS.map((name) => `${createHash("sha256").update(bytes.get(name)).digest("hex")}  ${name}`).join("\n")}\n`,
  );
}

test("checksum contract accepts exactly the four sorted fixed assets", () => {
  assert.deepEqual([...parseChecksums(valid).keys()], CHECKSUM_TARGETS);
});

test("checksum parser applies the shared underscore-safe asset grammar", () => {
  const underscored = valid.replace(
    ARCHIVE_ASSETS.skills,
    "openpage_skills.tar.gz",
  );
  assert.throws(() => parseChecksums(underscored), /Unknown checksum asset/u);
});

test("checksum contract rejects ambiguous or incomplete rows", () => {
  assert.throws(
    () =>
      parseChecksums(
        valid.replace(`  ${INSTALLER_ASSET}`, ` ${INSTALLER_ASSET}`),
      ),
    /Invalid checksum row/u,
  );
  assert.throws(
    () => parseChecksums(valid.toUpperCase()),
    /Invalid checksum row/u,
  );
  assert.throws(
    () =>
      parseChecksums(valid.replace(ARCHIVE_ASSETS.skills, "unknown.tar.gz")),
    /Unknown checksum asset/u,
  );
  assert.throws(
    () => parseChecksums(valid.split("\n").slice(0, 2).join("\n") + "\n"),
    new RegExp(`exactly ${CHECKSUM_TARGETS.length}`, "u"),
  );
  assert.throws(
    () =>
      parseChecksums(
        valid.replace(
          `${hash}  ${ARCHIVE_ASSETS.skills}`,
          `${hash}  ${INSTALLER_ASSET}`,
        ),
      ),
    /Duplicate checksum/u,
  );
});

test("asset verification rejects an oversized regular file before hashing it", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "openpage-assets-size-"));
  try {
    await writeFile(path.join(directory, CHECKSUMS_ASSET), valid);
    await writeFile(path.join(directory, LICENSE_ASSET), "license fixture");
    await writeFile(path.join(directory, INSTALLER_ASSET), "#!/bin/sh\n");
    await chmod(path.join(directory, INSTALLER_ASSET), 0o755);
    await writeFile(path.join(directory, ARCHIVE_ASSETS.skills), "skills");
    const oversized = await open(path.join(directory, ARCHIVE_ASSETS.cli), "w");
    await oversized.truncate(ASSET_SIZE_LIMITS[ARCHIVE_ASSETS.cli] + 1);
    await oversized.close();
    await assert.rejects(
      verifyReleaseAssets({ assetsDirectory: directory }),
      /openpage-page-cli\.tar\.gz exceeds the 134217728-byte/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("release verification rejects a missing or modified standalone LICENSE", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "openpage-assets-license-"),
  );
  try {
    await writeChecksumCompleteFixture(
      directory,
      Buffer.from("modified license\n"),
    );
    await assert.rejects(
      verifyReleaseAssets({ assetsDirectory: directory }),
      /does not match the Apache License 2\.0 text/u,
    );
    await rm(path.join(directory, LICENSE_ASSET));
    await assert.rejects(
      verifyReleaseAssets({ assetsDirectory: directory }),
      /Release asset allowlist mismatch/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
