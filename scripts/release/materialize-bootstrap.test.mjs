import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { buildReleaseAssets } from "./build-assets.mjs";
import { readAndValidateArchive } from "./archive-policy.mjs";
import { ARCHIVE_ASSETS } from "./distribution-contract.mjs";
import { materializeBootstrap } from "./materialize-bootstrap.mjs";

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, "../..");

test("tracked bootstrap materializes the exact owned schema accepted before candidate upgrade", async () => {
  const temporary = await mkdtemp(
    path.join(os.tmpdir(), "openpage-bootstrap-schema-"),
  );
  try {
    const prefix = path.join(temporary, "prefix with spaces");
    const result = await materializeBootstrap({
      prefix,
      workspaceDirectory: root,
    });
    const manifestFile = path.join(result.versionDirectory, "manifest.json");
    const marker = JSON.parse(
      await readFile(
        path.join(result.versionDirectory, ".openpage-owner.json"),
        "utf8",
      ),
    );
    assert.equal(marker.schemaVersion, 1);
    assert.equal(marker.version, "0.0.0");
    assert.equal(
      marker.manifestSha256,
      createHash("sha256")
        .update(await readFile(manifestFile))
        .digest("hex"),
    );
    assert.equal(
      await readlink(path.join(prefix, "share/openpage/current")),
      "versions/0.0.0",
    );
    assert.equal(
      await readlink(path.join(prefix, "bin/page")),
      "../share/openpage/current/package/dist/main.js",
    );
    assert.equal(
      (
        await execFileAsync(path.join(prefix, "bin/page"), ["--version"])
      ).stdout.trim(),
      "0.0.0",
    );
    assert.equal((await lstat(manifestFile)).mode & 0o777, 0o644);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("exact candidate installer and assets upgrade the tracked bootstrap from 0.0.0", async () => {
  const temporary = await mkdtemp(
    path.join(os.tmpdir(), "openpage-bootstrap-upgrade-"),
  );
  const executableDependency = path.join(
    root,
    "node_modules/.pnpm/is-docker@3.0.0/node_modules/is-docker/cli.js",
  );
  const originalDependencyMode =
    (await lstat(executableDependency)).mode & 0o777;
  try {
    const prefix = path.join(temporary, "prefix with spaces");
    const home = path.join(temporary, "home");
    const assets = path.join(temporary, "candidate-assets");
    const repeatedAssets = path.join(temporary, "repeated-candidate-assets");
    const commands = path.join(temporary, "commands");
    await mkdir(home, { recursive: true });
    await mkdir(commands);
    await materializeBootstrap({ prefix, workspaceDirectory: root });
    await chmod(executableDependency, 0o755);
    const { version } = await buildReleaseAssets({
      workspaceDirectory: root,
      outputDirectory: assets,
      epoch: 0,
    });
    await buildReleaseAssets({
      workspaceDirectory: root,
      outputDirectory: repeatedAssets,
      epoch: 0,
    });
    assert.equal((await lstat(executableDependency)).mode & 0o777, 0o755);
    for (const directory of [assets, repeatedAssets]) {
      const archive = await readAndValidateArchive(
        path.join(directory, ARCHIVE_ASSETS.cli),
        "cli",
      );
      assert.equal(
        archive.manifest.entries.find(
          (entry) =>
            entry.path ===
            "package/node_modules/.pnpm/is-docker@3.0.0/node_modules/is-docker/cli.js",
        )?.mode,
        0o644,
      );
    }
    const archiveHashes = await Promise.all(
      [assets, repeatedAssets].map(async (directory) =>
        createHash("sha256")
          .update(await readFile(path.join(directory, ARCHIVE_ASSETS.cli)))
          .digest("hex"),
      ),
    );
    assert.equal(archiveHashes[0], archiveHashes[1]);
    for (const [name, target] of [
      ["node", process.execPath],
      ["awk", "/usr/bin/awk"],
      ["mktemp", "/usr/bin/mktemp"],
      ["rm", "/bin/rm"],
      ["cat", "/bin/cat"],
      ["tar", "/usr/bin/tar"],
    ]) {
      await symlink(target, path.join(commands, name));
    }
    await writeFile(
      path.join(commands, "curl"),
      `#!/bin/sh
set -eu
destination=
url=
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then destination=$2; shift 2; continue; fi
  url=$1
  shift
done
asset=\${url##*/}
/bin/cp '${assets}'/"$asset" "$destination"
`,
      { mode: 0o755 },
    );
    await execFileAsync(
      "/bin/sh",
      [
        path.join(assets, "install-page.sh"),
        "--version",
        version,
        "--prefix",
        prefix,
        "--non-interactive",
      ],
      { env: { HOME: home, PATH: commands }, timeout: 30_000 },
    );
    const launcher = path.join(prefix, "bin/page");
    assert.equal(
      (
        await execFileAsync(launcher, ["--version"], {
          env: { ...process.env, HOME: home },
        })
      ).stdout.trim(),
      version,
    );
    assert.equal(
      await readlink(path.join(prefix, "share/openpage/current")),
      `versions/${version}`,
    );
    assert.equal(
      JSON.parse(
        await readFile(
          path.join(
            prefix,
            "share/openpage/versions/0.0.0/.openpage-owner.json",
          ),
          "utf8",
        ),
      ).version,
      "0.0.0",
    );
  } finally {
    await chmod(executableDependency, originalDependencyMode);
    await rm(temporary, { recursive: true, force: true });
  }
});
