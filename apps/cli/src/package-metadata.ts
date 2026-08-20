import { createRequire } from "node:module";

type PackageManifest = {
  version: string;
};

export function readPackageVersion(manifest: unknown): string {
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("version" in manifest) ||
    typeof manifest.version !== "string" ||
    manifest.version.length === 0
  ) {
    throw new TypeError("The CLI package manifest must declare a version.");
  }
  return (manifest as PackageManifest).version;
}

const require = createRequire(import.meta.url);
const packageManifest: unknown = require("../package.json");

export const CLI_VERSION = readPackageVersion(packageManifest);
