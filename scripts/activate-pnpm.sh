#!/bin/sh

set -eu

manifest=${1:-package.json}

package_manager=$(
  node - "$manifest" <<'NODE'
const fs = require("node:fs");

const manifestPath = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const packageManager = manifest.packageManager;

if (
  typeof packageManager !== "string" ||
  !/^pnpm@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(packageManager)
) {
  console.error(
    `${manifestPath} packageManager must pin an exact pnpm version (pnpm@x.y.z)`,
  );
  process.exit(1);
}

process.stdout.write(packageManager);
NODE
)

pnpm_version=${package_manager#pnpm@}

actual_version=
if command -v pnpm >/dev/null 2>&1; then
  actual_version=$(pnpm --version 2>/dev/null || true)
fi

if [ "$actual_version" != "$pnpm_version" ]; then
  if command -v corepack >/dev/null 2>&1; then
    corepack enable
    corepack prepare "$package_manager" --activate
  elif command -v npm >/dev/null 2>&1; then
    npm install --global "$package_manager"
  else
    echo "cannot activate $package_manager: neither corepack nor npm is available" >&2
    exit 1
  fi
fi

actual_version=$(pnpm --version)
if [ "$actual_version" != "$pnpm_version" ]; then
  echo "pnpm version mismatch: package.json requires $pnpm_version, activated $actual_version" >&2
  exit 1
fi
