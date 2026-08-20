import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
const workspaceDirectory = fileURLToPath(new URL("../", import.meta.url));
const cliPackageDirectory = path.join(workspaceDirectory, "apps", "cli");
const expectedModuleBases = [
  "dist/api/credential-provider",
  "dist/api/page-api",
  "dist/api/request-timeout",
  "dist/artifacts/artifact-errors",
  "dist/artifacts/artifact-file",
  "dist/artifacts/artifact-preparer",
  "dist/artifacts/directory-zip",
  "dist/artifacts/index",
  "dist/artifacts/verified-file",
  "dist/artifacts/zip-preflight",
  "dist/cli",
  "dist/cli-error",
  "dist/commands/audit-options",
  "dist/commands/command-handlers",
  "dist/config/api-url",
  "dist/config/config-store",
  "dist/main",
  "dist/output/renderer",
  "dist/package-metadata",
  "dist/runtime/browser-launcher",
  "dist/runtime/signal-context",
  "dist/targets/site-target",
];
const generatedSuffixes = [".d.ts", ".d.ts.map", ".js", ".js.map"];

export const expectedCliPackFiles = [
  ...expectedModuleBases.flatMap((base) =>
    generatedSuffixes.map((suffix) => `${base}${suffix}`),
  ),
  "package.json",
].sort();

export function verifyCliPack(options) {
  const actualFiles = options.manifest.files.map((entry) => entry.path).sort();
  assert.deepEqual(
    actualFiles,
    expectedCliPackFiles,
    "CLI package files must match the exact runtime allowlist",
  );
  assert.equal(options.manifest.name, "@static-html-publishing/cli");
  assert.equal(options.manifest.version, options.sourcePackage.version);
  assert.equal(options.packedPackage.version, options.sourcePackage.version);
  assert.deepEqual(options.packedPackage.bin, { page: "./dist/main.js" });
  assert.match(options.mainSource, /^#!\/usr\/bin\/env node\n/u);
  assert.notEqual(
    options.mainMode & 0o111,
    0,
    "The packed page bin target must be executable",
  );
}

export async function packAndVerifyCli() {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "openpage-cli-pack-check-"),
  );
  try {
    const { stdout } = await execFileAsync(
      "pnpm",
      ["pack", "--json", "--pack-destination", temporaryDirectory],
      {
        cwd: cliPackageDirectory,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    const manifest = JSON.parse(stdout);
    await execFileAsync(
      "tar",
      ["-xzf", manifest.filename, "-C", temporaryDirectory],
      { encoding: "utf8" },
    );
    const packageDirectory = path.join(temporaryDirectory, "package");
    const mainPath = path.join(packageDirectory, "dist", "main.js");
    const [sourcePackage, packedPackage, mainSource, mainStats] =
      await Promise.all([
        readFile(path.join(cliPackageDirectory, "package.json"), "utf8").then(
          JSON.parse,
        ),
        readFile(path.join(packageDirectory, "package.json"), "utf8").then(
          JSON.parse,
        ),
        readFile(mainPath, "utf8"),
        stat(mainPath),
      ]);
    verifyCliPack({
      manifest,
      sourcePackage,
      packedPackage,
      mainSource,
      mainMode: mainStats.mode,
    });
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function main() {
  await packAndVerifyCli();
  process.stdout.write(
    "CLI pack check passed: exact files, page bin mapping, executable mode, and shebang\n",
  );
}

const invokedPath =
  process.argv[1] === undefined
    ? undefined
    : pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
