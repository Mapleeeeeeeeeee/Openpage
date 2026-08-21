import assert from "node:assert/strict";
import test from "node:test";
import {
  ARCHIVE_ASSETS,
  ARCHIVE_ROOTS,
  ASSET_NAMES,
  CHECKSUMS_ASSET,
  CHECKSUM_TARGETS,
  DISTRIBUTION_CONTRACT,
  INSTALLER_ASSET,
  SKILL_NAMES,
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
    archiveAssets: ARCHIVE_ASSETS,
    archiveRoots: ARCHIVE_ROOTS,
    installerAsset: INSTALLER_ASSET,
    checksumsAsset: CHECKSUMS_ASSET,
    checksumTargets: CHECKSUM_TARGETS,
    assetNames: ASSET_NAMES,
    skillNames: SKILL_NAMES,
  });
});

test("distribution contract collections cannot be mutated by consumers", () => {
  for (const value of [
    ARCHIVE_ASSETS,
    ARCHIVE_ROOTS,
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
});
