export const ARCHIVE_ASSETS = Object.freeze({
  cli: "openpage-page-cli.tar.gz",
  skills: "openpage-skills.tar.gz",
});

export const ARCHIVE_ROOTS = Object.freeze({
  cli: "openpage-page-cli",
  skills: "openpage-skills",
});

export const INSTALLER_ASSET = "install-page.sh";
export const CHECKSUMS_ASSET = "checksums.txt";

export const CHECKSUM_TARGETS = Object.freeze(
  [ARCHIVE_ASSETS.cli, ARCHIVE_ASSETS.skills, INSTALLER_ASSET].sort(),
);

export const ASSET_NAMES = Object.freeze(
  [CHECKSUMS_ASSET, ...CHECKSUM_TARGETS].sort(),
);

export const SKILL_NAMES = Object.freeze([
  "openpage-admin",
  "openpage-publish",
]);

export const DISTRIBUTION_CONTRACT = Object.freeze({
  archiveAssets: ARCHIVE_ASSETS,
  archiveRoots: ARCHIVE_ROOTS,
  installerAsset: INSTALLER_ASSET,
  checksumsAsset: CHECKSUMS_ASSET,
  checksumTargets: CHECKSUM_TARGETS,
  assetNames: ASSET_NAMES,
  skillNames: SKILL_NAMES,
});
