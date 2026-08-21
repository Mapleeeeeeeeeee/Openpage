import assert from "node:assert/strict";
import test from "node:test";
import {
  ARCHIVE_ASSETS,
  ARCHIVE_LIMITS,
  ARCHIVE_ROOTS,
  ASSET_SIZE_LIMITS,
  ASSET_NAMES,
  CHECKSUMS_ASSET,
  CHECKSUM_TARGETS,
  DISTRIBUTION_CONTRACT,
  INSTALLER_ASSET,
  LATEST_METADATA_MAX_BYTES,
  OWNER_IDENTITY,
  SAFE_ASSET_NAME_PATTERN,
  SAFE_ASSET_NAME_PATTERN_SOURCE,
  SKILL_NAMES,
  STABLE_VERSION_PATTERN_SOURCE,
  githubRepositoryFromOwnerIdentity,
} from "./distribution-contract.mjs";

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
  assert.equal(OWNER_IDENTITY, "github.com/Mapleeeeeeeeeee/Openpage");
  assert.deepEqual(SKILL_NAMES, ["openpage-admin", "openpage-publish"]);
  assert.deepEqual(CHECKSUM_TARGETS, [
    "install-page.sh",
    "openpage-page-cli.tar.gz",
    "openpage-skills.tar.gz",
  ]);
  assert.deepEqual(ASSET_NAMES, [
    "checksums.txt",
    "install-page.sh",
    "openpage-page-cli.tar.gz",
    "openpage-skills.tar.gz",
  ]);
  assert.deepEqual(DISTRIBUTION_CONTRACT, {
    ownerIdentity: OWNER_IDENTITY,
    stableVersionPatternSource: STABLE_VERSION_PATTERN_SOURCE,
    safeAssetNamePatternSource: SAFE_ASSET_NAME_PATTERN_SOURCE,
    archiveAssets: ARCHIVE_ASSETS,
    archiveRoots: ARCHIVE_ROOTS,
    installerAsset: INSTALLER_ASSET,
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
  assert.equal(
    new RegExp(`^${STABLE_VERSION_PATTERN_SOURCE}$`, "u").test("01.2.3"),
    false,
  );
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
