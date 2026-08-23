import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  ARCHIVE_SCHEMA_VERSION,
  ARCHIVE_ASSETS,
  ARCHIVE_LIMITS,
  ARCHIVE_ROOTS,
  ASSET_SIZE_LIMITS,
  ASSET_NAMES,
  CHECKSUMS_ASSET,
  CHECKSUM_TARGETS,
  DISTRIBUTION_CONTRACT,
  INSTALLER_ASSET,
  LICENSE_ASSET,
  LICENSE_IDENTIFIER,
  LICENSE_SHA256,
  LATEST_METADATA_MAX_BYTES,
  OWNER_IDENTITY,
  SAFE_ASSET_NAME_PATTERN,
  SAFE_ASSET_NAME_PATTERN_SOURCE,
  SKILL_NAMES,
  STABLE_VERSION_PATTERN,
  STABLE_VERSION_PATTERN_SOURCE,
  githubRepositoryFromOwnerIdentity,
} from "./distribution-contract.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

function assertArchiveContractConsumers(manifestSource, policySource) {
  assert.match(
    manifestSource,
    /import \{ ARCHIVE_SCHEMA_VERSION \} from "\.\/distribution-contract\.mjs"/u,
  );
  assert.match(manifestSource, /schemaVersion: ARCHIVE_SCHEMA_VERSION/u);
  assert.doesNotMatch(
    manifestSource,
    /export const ARCHIVE_SCHEMA_VERSION\s*=\s*\d/u,
  );
  assert.match(
    policySource,
    /manifest\.schemaVersion !== ARCHIVE_SCHEMA_VERSION/u,
  );
  assert.match(
    policySource,
    /!STABLE_VERSION_PATTERN\.test\(manifest\.version\)/u,
  );
  assert.doesNotMatch(
    policySource,
    /manifest\.schemaVersion !== \d|\^\(0\|\[1-9\]\[0-9\]\*\)\\\./u,
  );
}

test("distribution contract exposes the complete fixed release surface", () => {
  assert.deepEqual(ARCHIVE_ASSETS, {
    cli: "openpage-page-cli.tar.gz",
    skills: "openpage-skills.tar.gz",
  });
  assert.deepEqual(ARCHIVE_ROOTS, {
    cli: "openpage-page-cli",
    skills: "openpage-skills",
  });
  assert.equal(INSTALLER_ASSET, "install-page.sh");
  assert.equal(CHECKSUMS_ASSET, "checksums.txt");
  assert.equal(LICENSE_ASSET, "LICENSE");
  assert.equal(LICENSE_IDENTIFIER, "Apache-2.0");
  assert.equal(
    LICENSE_SHA256,
    "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
  );
  assert.equal(OWNER_IDENTITY, "github.com/Mapleeeeeeeeeee/Openpage");
  assert.deepEqual(SKILL_NAMES, ["openpage-admin", "openpage-publish"]);
  assert.deepEqual(CHECKSUM_TARGETS, [
    "LICENSE",
    "install-page.sh",
    "openpage-page-cli.tar.gz",
    "openpage-skills.tar.gz",
  ]);
  assert.deepEqual(ASSET_NAMES, [
    "LICENSE",
    "checksums.txt",
    "install-page.sh",
    "openpage-page-cli.tar.gz",
    "openpage-skills.tar.gz",
  ]);
  assert.deepEqual(DISTRIBUTION_CONTRACT, {
    ownerIdentity: OWNER_IDENTITY,
    archiveSchemaVersion: ARCHIVE_SCHEMA_VERSION,
    stableVersionPatternSource: STABLE_VERSION_PATTERN_SOURCE,
    safeAssetNamePatternSource: SAFE_ASSET_NAME_PATTERN_SOURCE,
    archiveAssets: ARCHIVE_ASSETS,
    archiveRoots: ARCHIVE_ROOTS,
    installerAsset: INSTALLER_ASSET,
    licenseAsset: LICENSE_ASSET,
    licenseIdentifier: LICENSE_IDENTIFIER,
    licenseSha256: LICENSE_SHA256,
    checksumsAsset: CHECKSUMS_ASSET,
    checksumTargets: CHECKSUM_TARGETS,
    assetNames: ASSET_NAMES,
    skillNames: SKILL_NAMES,
    archiveLimits: ARCHIVE_LIMITS,
    assetSizeLimits: ASSET_SIZE_LIMITS,
    latestMetadataMaxBytes: LATEST_METADATA_MAX_BYTES,
  });
});

test("repository routes and serialized validation patterns come from the contract", () => {
  assert.equal(
    githubRepositoryFromOwnerIdentity("github.com/new-owner/renamed_repo"),
    "new-owner/renamed_repo",
  );
  assert.throws(
    () => githubRepositoryFromOwnerIdentity("gitlab.com/owner/repo"),
    /github\.com\/OWNER\/REPO/u,
  );
  assert.equal(STABLE_VERSION_PATTERN.test("01.2.3"), false);
  assert.equal(SAFE_ASSET_NAME_PATTERN.test("asset_name.tar.gz"), true);
});

test("distribution contract collections cannot be mutated by consumers", () => {
  for (const value of [
    ARCHIVE_ASSETS,
    ARCHIVE_LIMITS,
    ARCHIVE_ROOTS,
    ASSET_SIZE_LIMITS,
    ASSET_NAMES,
    CHECKSUM_TARGETS,
    DISTRIBUTION_CONTRACT,
    SKILL_NAMES,
  ]) {
    assert.equal(Object.isFrozen(value), true);
  }
  assert.throws(() => SKILL_NAMES.push("foreign-skill"), TypeError);
  assert.throws(() => {
    ARCHIVE_ROOTS.cli = "foreign-root";
  }, TypeError);
  assert.throws(() => {
    ARCHIVE_LIMITS.compressedBytes = 1;
  }, TypeError);
});

test("archive producer and verifier reject local schema or version policy copies", async () => {
  const [manifestSource, policySource] = await Promise.all([
    readFile(
      path.join(repositoryRoot, "scripts/release/archive-manifest.mjs"),
      "utf8",
    ),
    readFile(
      path.join(repositoryRoot, "scripts/release/archive-policy.mjs"),
      "utf8",
    ),
  ]);
  assertArchiveContractConsumers(manifestSource, policySource);
  assert.throws(() =>
    assertArchiveContractConsumers(
      manifestSource.replace(
        "schemaVersion: ARCHIVE_SCHEMA_VERSION",
        "schemaVersion: 1",
      ),
      policySource,
    ),
  );
  assert.throws(() =>
    assertArchiveContractConsumers(
      manifestSource,
      policySource.replace(
        "manifest.schemaVersion !== ARCHIVE_SCHEMA_VERSION",
        "manifest.schemaVersion !== 1",
      ),
    ),
  );
  assert.throws(() =>
    assertArchiveContractConsumers(
      manifestSource,
      policySource.replace(
        "!STABLE_VERSION_PATTERN.test(manifest.version)",
        "!/^[0-9]+\\.[0-9]+\\.[0-9]+$/.test(manifest.version)",
      ),
    ),
  );
});
