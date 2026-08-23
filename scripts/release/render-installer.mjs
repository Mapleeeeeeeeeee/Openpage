#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { DISTRIBUTION_CONTRACT } from "./distribution-contract.mjs";
import { assertStableVersion } from "./verify-versions.mjs";

const releaseDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(releaseDirectory, "../..");
const templatePath = path.join(releaseDirectory, "install-page.template.sh");
const archivePolicyPath = path.join(releaseDirectory, "archive-policy.mjs");
const distributionContractPath = path.join(
  releaseDirectory,
  "distribution-contract.mjs",
);
const outputPath = path.join(repositoryRoot, "install-page.sh");

const checkOnly = process.argv.slice(2).includes("--check");
if (process.argv.length > (checkOnly ? 3 : 2)) {
  throw new Error("Usage: node scripts/release/render-installer.mjs [--check]");
}

const [template, archivePolicy, distributionContract, packageManifest] =
  await Promise.all([
    readFile(templatePath, "utf8"),
    readFile(archivePolicyPath, "utf8"),
    readFile(distributionContractPath, "utf8"),
    readFile(path.join(repositoryRoot, "package.json"), "utf8").then(
      JSON.parse,
    ),
  ]);

assertStableVersion(packageManifest.version, "Root package version");
if (archivePolicy.includes("__OPENPAGE_ARCHIVE_POLICY_END__")) {
  throw new Error("Archive policy contains the installer section marker.");
}
if (distributionContract.includes("__OPENPAGE_DISTRIBUTION_CONTRACT_END__")) {
  throw new Error(
    "Distribution contract contains the installer section marker.",
  );
}

const rendered = template
  .replaceAll("@OPENPAGE_INSTALLER_VERSION@", packageManifest.version)
  .replace(
    "@OPENPAGE_DISTRIBUTION_CONTRACT_JSON@",
    JSON.stringify(DISTRIBUTION_CONTRACT),
  )
  .replace("@OPENPAGE_DISTRIBUTION_CONTRACT_SOURCE@", () =>
    distributionContract.trimEnd(),
  )
  .replace("@OPENPAGE_ARCHIVE_POLICY_SOURCE@", () => archivePolicy.trimEnd());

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
