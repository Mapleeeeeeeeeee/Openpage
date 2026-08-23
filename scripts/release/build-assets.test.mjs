import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  link,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  buildReleaseAssets,
  createDeterministicArchive,
  normalizeDeployedTree,
} from "./build-assets.mjs";
import {
  createArchiveManifest,
  serializeArchiveManifest,
} from "./archive-manifest.mjs";
import { smokeCandidateCli } from "./candidate-cli-smoke.mjs";
import { readAndValidateArchive } from "./archive-policy.mjs";
import {
  ARCHIVE_ASSETS,
  ASSET_NAMES,
  LICENSE_ASSET,
  LICENSE_SHA256,
} from "./distribution-contract.mjs";

const execFileAsync = promisify(execFile);
const sourceWorkspace = fileURLToPath(new URL("../../", import.meta.url));

async function digest(filePath) {
  return createHash("sha256")
    .update(await readFile(filePath))
    .digest("hex");
}

test("a clean checkout build packages and runs the relocated CLI without path-dependent bytes", async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), "openpage-two-roots-"));
  try {
    const hashes = [];
    const entryIdentities = [];
    for (const rootName of ["checkout-a", "a-much-longer-checkout-b"]) {
      const workspace = path.join(temporary, rootName);
      await cp(sourceWorkspace, workspace, {
        recursive: true,
        dereference: false,
        filter(source) {
          const relative = path.relative(sourceWorkspace, source);
          const segments = relative.split(path.sep);
          return (
            !segments.some(
              (segment) =>
                segment === ".git" ||
                segment === "node_modules" ||
                segment === "dist",
            ) && !relative.endsWith(".tsbuildinfo")
          );
        },
      });
      await execFileAsync(
        "pnpm",
        ["install", "--offline", "--frozen-lockfile"],
        {
          cwd: workspace,
          env: { ...process.env, CI: "true" },
          encoding: "utf8",
          maxBuffer: 20 * 1024 * 1024,
        },
      );
      await execFileAsync("pnpm", ["build"], {
        cwd: workspace,
        env: { ...process.env, CI: "true" },
        encoding: "utf8",
        maxBuffer: 20 * 1024 * 1024,
        timeout: 60_000,
      });
      const output = path.join(temporary, `${rootName}-assets`);
      await mkdir(output);
      await buildReleaseAssets({
        workspaceDirectory: workspace,
        outputDirectory: output,
      });
      assert.deepEqual((await readdir(output)).sort(), ASSET_NAMES);
      assert.equal(
        await digest(path.join(output, LICENSE_ASSET)),
        LICENSE_SHA256,
      );
      await smokeCandidateCli(output);
      const archivePath = path.join(output, ARCHIVE_ASSETS.cli);
      hashes.push(await digest(archivePath));
      const validated = await readAndValidateArchive(archivePath, "cli");
      const skills = await readAndValidateArchive(
        path.join(output, ARCHIVE_ASSETS.skills),
        "skills",
      );
      for (const archive of [validated, skills]) {
        assert.equal(
          archive.manifest.entries.find((entry) => entry.path === LICENSE_ASSET)
            ?.sha256,
          LICENSE_SHA256,
        );
      }
      entryIdentities.push(
        validated.manifest.entries.map((entry) => ({
          path: entry.path,
          size: entry.size,
          sha256: entry.sha256,
          target: entry.target,
        })),
      );
      const paths = validated.manifest.entries.map((entry) => entry.path);
      assert.equal(
        paths.some(
          (entryPath) =>
            /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)/u.test(entryPath) ||
            /\.d\.(?:c|m)?ts$/u.test(entryPath) ||
            entryPath.endsWith(".map"),
        ),
        false,
      );
      assert.equal(
        validated.entries.some((entry) =>
          entry.content?.includes(Buffer.from(workspace)),
        ),
        false,
      );
    }
    assert.deepEqual(entryIdentities[0], entryIdentities[1]);
    assert.equal(hashes[0], hashes[1]);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("dependency source modes normalize to one deterministic CLI archive", async () => {
  const temporary = await mkdtemp(
    path.join(tmpdir(), "openpage-mode-normalize-"),
  );
  try {
    const hashes = [];
    for (const [fixtureName, dependencyMode] of [
      ["posix-source", 0o755],
      ["non-posix-source", 0o644],
    ]) {
      const root = path.join(temporary, fixtureName, "openpage-page-cli");
      const dependency = path.join(
        root,
        "package",
        "node_modules",
        "fixture-dependency",
      );
      await mkdir(path.join(root, "package", "dist"), { recursive: true });
      await mkdir(dependency, { recursive: true });
      await cp(
        path.join(sourceWorkspace, "LICENSE"),
        path.join(root, "LICENSE"),
      );
      await writeFile(
        path.join(root, "package", "package.json"),
        '{"name":"fixture","version":"1.2.3","license":"Apache-2.0","bin":{"page":"./dist/main.js"}}\n',
      );
      await writeFile(
        path.join(root, "package", "dist", "main.js"),
        "#!/usr/bin/env node\n",
      );
      const dependencySource = path.join(
        temporary,
        `${fixtureName}-dependency-cli.js`,
      );
      await writeFile(dependencySource, "#!/usr/bin/env node\n");
      await chmod(dependencySource, dependencyMode);
      await link(dependencySource, path.join(dependency, "cli.js"));
      await symlink("cli.js", path.join(dependency, "cli-link.js"));

      await normalizeDeployedTree(root, new Set(["package/dist/main.js"]));
      assert.equal(
        (await stat(path.join(dependency, "cli.js"))).mode & 0o777,
        0o644,
      );
      assert.equal((await stat(dependencySource)).mode & 0o777, dependencyMode);
      assert.equal(
        (await stat(path.join(root, "package", "dist", "main.js"))).mode &
          0o777,
        0o755,
      );
      assert.equal(
        await readlink(path.join(dependency, "cli-link.js")),
        "cli.js",
      );

      const manifest = await createArchiveManifest({
        rootDirectory: root,
        product: "cli",
        version: "1.2.3",
      });
      await writeFile(
        path.join(root, "manifest.json"),
        serializeArchiveManifest(manifest),
        { mode: 0o644 },
      );
      const archive = path.join(temporary, `${fixtureName}.tar.gz`);
      await createDeterministicArchive({
        sourceDirectory: root,
        rootName: "openpage-page-cli",
        outputPath: archive,
        epoch: 0,
      });
      await readAndValidateArchive(archive, "cli");
      hashes.push(await digest(archive));
    }
    assert.equal(hashes[0], hashes[1]);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
