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
export const LICENSE_ASSET = "LICENSE";
export const LICENSE_IDENTIFIER = "Apache-2.0";
export const LICENSE_SHA256 =
  "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30";
export const OWNER_IDENTITY = "github.com/Mapleeeeeeeeeee/Openpage";
export const ARCHIVE_SCHEMA_VERSION = 1;
export const STABLE_VERSION_PATTERN_SOURCE =
  "(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)";
export const STABLE_VERSION_PATTERN = new RegExp(
  `^${STABLE_VERSION_PATTERN_SOURCE}$`,
  "u",
);
export const SAFE_ASSET_NAME_PATTERN_SOURCE = "[A-Za-z0-9._-]+";
export const SAFE_ASSET_NAME_PATTERN = new RegExp(
  `^${SAFE_ASSET_NAME_PATTERN_SOURCE}$`,
  "u",
);

export function githubRepositoryFromOwnerIdentity(
  ownerIdentity = OWNER_IDENTITY,
) {
  const match = /^github\.com\/([^/]+)\/([^/]+)$/u.exec(ownerIdentity);
  if (match === null)
    throw new Error("owner identity must be github.com/OWNER/REPO");
  return `${match[1]}/${match[2]}`;
}

export const CHECKSUM_TARGETS = Object.freeze(
  [
    ARCHIVE_ASSETS.cli,
    ARCHIVE_ASSETS.skills,
    INSTALLER_ASSET,
    LICENSE_ASSET,
  ].sort(),
);

export const ASSET_NAMES = Object.freeze(
  [CHECKSUMS_ASSET, ...CHECKSUM_TARGETS].sort(),
);

export const SKILL_NAMES = Object.freeze([
  "openpage-admin",
  "openpage-publish",
]);

export const ARCHIVE_LIMITS = Object.freeze({
  compressedBytes: 128 * 1024 * 1024,
  uncompressedBytes: 512 * 1024 * 1024,
  fileBytes: 96 * 1024 * 1024,
  entries: 50_000,
  pathBytes: 4096,
  pathSegmentBytes: 255,
  paxBytes: 16 * 1024,
  manifestBytes: 16 * 1024 * 1024,
});

export const ASSET_SIZE_LIMITS = Object.freeze({
  [CHECKSUMS_ASSET]: 64 * 1024,
  [INSTALLER_ASSET]: 4 * 1024 * 1024,
  [LICENSE_ASSET]: 64 * 1024,
  [ARCHIVE_ASSETS.cli]: ARCHIVE_LIMITS.compressedBytes,
  [ARCHIVE_ASSETS.skills]: ARCHIVE_LIMITS.compressedBytes,
});

export const LATEST_METADATA_MAX_BYTES = 1024 * 1024;

export const DISTRIBUTION_CONTRACT = Object.freeze({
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
