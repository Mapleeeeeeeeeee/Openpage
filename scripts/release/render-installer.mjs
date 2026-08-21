#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const releaseDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(releaseDirectory, "../..");
const templatePath = path.join(releaseDirectory, "install-page.template.sh");
const archivePolicyPath = path.join(releaseDirectory, "archive-policy.mjs");
const outputPath = path.join(repositoryRoot, "install-page.sh");

const checkOnly = process.argv.slice(2).includes("--check");
if (process.argv.length > (checkOnly ? 3 : 2)) {
  throw new Error("Usage: node scripts/release/render-installer.mjs [--check]");
}

const [template, archivePolicy, packageManifest] = await Promise.all([
  readFile(templatePath, "utf8"),
  readFile(archivePolicyPath, "utf8"),
  readFile(path.join(repositoryRoot, "package.json"), "utf8").then(JSON.parse),
]);

if (!/^\d+\.\d+\.\d+$/.test(packageManifest.version)) {
  throw new Error("Root package version must be stable SemVer.");
}
if (archivePolicy.includes("__OPENPAGE_ARCHIVE_POLICY_END__")) {
  throw new Error("Archive policy contains the installer section marker.");
}

const rendered = template
  .replaceAll("@OPENPAGE_INSTALLER_VERSION@", packageManifest.version)
  .replace("@OPENPAGE_ARCHIVE_POLICY_SOURCE@", archivePolicy.trimEnd());

if (rendered.includes("@OPENPAGE_")) {
  throw new Error("Installer template contains an unresolved placeholder.");
}

if (checkOnly) {
  const current = await readFile(outputPath, "utf8").catch(() => "");
  if (current !== rendered) {
    process.stderr.write(
      "install-page.sh is stale; run node scripts/release/render-installer.mjs\n",
    );
    process.exitCode = 1;
  }
} else {
  await writeFile(outputPath, rendered, { mode: 0o755 });
}
