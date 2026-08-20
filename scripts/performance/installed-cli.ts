import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type InstalledCli = {
  shimPath: string;
  packageDirectory: string;
  version: string;
};

export async function installPackedCli(
  workspaceRoot: string,
  ownedRoot: string,
): Promise<InstalledCli> {
  const packDirectory = path.join(ownedRoot, "packs");
  const installDirectory = path.join(ownedRoot, "installed-cli");
  await Promise.all([
    mkdir(packDirectory, { recursive: true }),
    mkdir(installDirectory, { recursive: true }),
  ]);
  const archives: string[] = [];
  for (const relativeDirectory of [
    "packages/contracts",
    "packages/artifact-policy",
    "packages/api-client",
    "apps/cli",
  ]) {
    const { stdout } = await execFileAsync(
      "pnpm",
      ["pack", "--json", "--pack-destination", packDirectory],
      {
        cwd: path.join(workspaceRoot, relativeDirectory),
        encoding: "utf8",
        maxBuffer: 10 * 1_048_576,
      },
    );
    archives.push((JSON.parse(stdout) as { filename: string }).filename);
  }
  await execFileAsync(
    "npm",
    [
      "install",
      "--prefix",
      installDirectory,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      ...archives,
    ],
    {
      cwd: installDirectory,
      encoding: "utf8",
      env: {
        ...process.env,
        npm_config_cache: path.join(ownedRoot, "npm-cache"),
        npm_config_userconfig: path.join(ownedRoot, "npmrc"),
      },
      maxBuffer: 10 * 1_048_576,
    },
  );
  const packageDirectory = path.join(
    installDirectory,
    "node_modules",
    "@static-html-publishing",
    "cli",
  );
  const shimPath = path.join(installDirectory, "node_modules", ".bin", "page");
  const manifest = JSON.parse(
    await readFile(path.join(packageDirectory, "package.json"), "utf8"),
  ) as { version: string; bin: unknown };
  assert.deepEqual(manifest.bin, { page: "./dist/main.js" });
  assert.equal((await lstat(shimPath)).isSymbolicLink(), true);
  assert.equal(
    await realpath(shimPath),
    await realpath(path.join(packageDirectory, "dist", "main.js")),
  );
  const { stdout, stderr } = await execFileAsync(shimPath, ["--version"], {
    cwd: ownedRoot,
    encoding: "utf8",
  });
  assert.equal(stderr, "");
  assert.equal(stdout, `${manifest.version}\n`);
  return { shimPath, packageDirectory, version: manifest.version };
}
