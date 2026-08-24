import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");
const activationScript = path.join(root, "scripts/activate-pnpm.sh");

test("project packageManager pins the exact pnpm 11.19.0 release", async () => {
  const manifest = JSON.parse(
    await readFile(path.join(root, "package.json"), "utf8"),
  );
  assert.equal(manifest.packageManager, "pnpm@11.19.0");
});

test("packageManager is the exact pnpm version selected by the activation script", async (t) => {
  const fixture = await toolchainFixture(t, "pnpm@9.8.7");

  const result = await fixture.run();

  assert.equal(result.code, 0, result.stderr);
  assert.equal(await fixture.selectedVersion(), "9.8.7");
});

test("activation installs the pinned pnpm release when Corepack is unavailable", async (t) => {
  const fixture = await toolchainFixture(t, "pnpm@9.8.7", {
    corepack: false,
  });

  const result = await fixture.run();

  assert.equal(result.code, 0, result.stderr);
  assert.equal(await fixture.selectedVersion(), "9.8.7");
});

test("activation keeps an exact pnpm already on PATH without reinstalling it", async (t) => {
  const fixture = await toolchainFixture(t, "pnpm@9.8.7", {
    existingPnpmVersion: "9.8.7",
  });

  const result = await fixture.run();

  assert.equal(result.code, 0, result.stderr);
  assert.equal(await fixture.selectedVersion(), null);
  assert.equal(await fixture.wasInvoked("corepack"), false);
  assert.equal(await fixture.wasInvoked("npm"), false);
});

test("activation fails when the selected pnpm executable drifts from packageManager", async (t) => {
  const fixture = await toolchainFixture(t, "pnpm@9.8.7");

  const result = await fixture.run({ STUB_PNPM_VERSION: "9.8.6" });

  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /requires 9\.8\.7, activated 9\.8\.6/u);
});

test("activation rejects non-pnpm and floating packageManager declarations", async (t) => {
  for (const packageManager of ["npm@11.0.0", "pnpm@latest", "pnpm@9.8"]) {
    const fixture = await toolchainFixture(t, packageManager);
    const result = await fixture.run();
    assert.notEqual(result.code, 0, packageManager);
    assert.match(result.stderr, /must pin an exact pnpm version/u);
    assert.equal(await fixture.selectedVersion(), null);
  }
});

async function toolchainFixture(
  t,
  packageManager,
  { corepack = true, existingPnpmVersion = "9.8.6" } = {},
) {
  const directory = await mkdtemp(
    path.join(tmpdir(), "openpage-pnpm-toolchain-"),
  );
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const bin = path.join(directory, "bin");
  const manifest = path.join(directory, "package.json");
  const selected = path.join(directory, "selected-version");
  const invocations = new Map(
    ["corepack", "npm"].map((command) => [
      command,
      path.join(directory, `${command}-invoked`),
    ]),
  );
  await mkdir(bin);
  await symlink(process.execPath, path.join(bin, "node"));
  await writeFile(manifest, `${JSON.stringify({ packageManager })}\n`);
  if (corepack) {
    await executable(
      path.join(bin, "corepack"),
      `#!/bin/sh\nset -eu\nif [ "$1" = prepare ]; then : > "$STUB_COREPACK_INVOKED"; printf '%s' "\${2#pnpm@}" > "$STUB_SELECTED_VERSION"; fi\n`,
    );
  }
  await executable(
    path.join(bin, "npm"),
    '#!/bin/sh\nset -eu\nif [ "$1" = install ] && [ "$2" = --global ]; then : > "$STUB_NPM_INVOKED"; printf "%s" "${3#pnpm@}" > "$STUB_SELECTED_VERSION"; exit 0; fi\necho "unexpected npm invocation" >&2\nexit 2\n',
  );
  await executable(
    path.join(bin, "pnpm"),
    '#!/bin/sh\nset -eu\nif [ "${1:-}" = --version ]; then\n  if [ -n "${STUB_PNPM_VERSION:-}" ]; then printf "%s\\n" "$STUB_PNPM_VERSION"; elif [ -f "$STUB_SELECTED_VERSION" ]; then cat "$STUB_SELECTED_VERSION"; else printf "%s\\n" "$STUB_EXISTING_PNPM_VERSION"; fi\n  exit 0\nfi\nexit 2\n',
  );

  return {
    async run(extraEnvironment = {}) {
      const { spawn } = await import("node:child_process");
      return await new Promise((resolve, reject) => {
        const child = spawn("sh", [activationScript, manifest], {
          env: {
            ...process.env,
            ...extraEnvironment,
            PATH: `${bin}:/usr/bin:/bin`,
            STUB_SELECTED_VERSION: selected,
            STUB_EXISTING_PNPM_VERSION: existingPnpmVersion,
            STUB_COREPACK_INVOKED: invocations.get("corepack"),
            STUB_NPM_INVOKED: invocations.get("npm"),
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout
          .setEncoding("utf8")
          .on("data", (chunk) => (stdout += chunk));
        child.stderr
          .setEncoding("utf8")
          .on("data", (chunk) => (stderr += chunk));
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, stdout, stderr }));
      });
    },
    async selectedVersion() {
      try {
        return await readFile(selected, "utf8");
      } catch (error) {
        if (error?.code === "ENOENT") return null;
        throw error;
      }
    },
    async wasInvoked(command) {
      try {
        await readFile(invocations.get(command));
        return true;
      } catch (error) {
        if (error?.code === "ENOENT") return false;
        throw error;
      }
    },
  };
}

async function executable(filename, source) {
  await writeFile(filename, source);
  await chmod(filename, 0o755);
}
