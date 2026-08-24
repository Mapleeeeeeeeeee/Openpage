import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  cp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const packageDirectory = path.resolve(import.meta.dirname, "..");
const builtMain = path.join(packageDirectory, "dist", "main.js");
let isolatedHome: string;

beforeAll(async () => {
  isolatedHome = await mkdtemp(path.join(tmpdir(), "page-built-cli-"));
  execFileSync("pnpm", ["exec", "tsc", "-p", "tsconfig.json"], {
    cwd: packageDirectory,
    env: process.env,
    stdio: "pipe",
  });
});

afterAll(async () => {
  await rm(isolatedHome, { recursive: true, force: true });
});

describe("built page binary", () => {
  it("retains an executable shebang and forwards raw argv to Commander", async () => {
    const source = await readFile(builtMain, "utf8");
    expect(source.startsWith("#!/usr/bin/env node\n")).toBe(true);
    const result = spawnSync(process.execPath, [builtMain, "--help"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: isolatedHome,
        XDG_CONFIG_HOME: path.join(isolatedHome, "config"),
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: page [options] [command]");
    expect(result.stderr).toBe("");
    await expect(
      stat(path.join(isolatedHome, "config", "openpage")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports an actionable diagnostic before loading the CLI on an unsupported Node.js major", async () => {
    const runtimeOverride = path.join(
      isolatedHome,
      "unsupported-node-runtime.cjs",
    );
    await writeFile(
      runtimeOverride,
      'Object.defineProperty(process.versions, "node", { value: "25.0.0" });\n',
    );

    const result = spawnSync(
      process.execPath,
      ["--require", runtimeOverride, builtMain, "--help"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: isolatedHome,
          XDG_CONFIG_HOME: path.join(isolatedHome, "config"),
        },
      },
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "UNSUPPORTED_NODE_RUNTIME: Openpage CLI requires Node.js 24.x or 26.x. Found Node.js 25.0.0. Install Node.js 24.x or 26.x and rerun.\n",
    );
    await expect(
      stat(path.join(isolatedHome, "config", "openpage")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("runs help, version, and commands through an installed bin symlink", async () => {
    const binDirectory = path.join(isolatedHome, "installed-bin");
    const binPath = path.join(binDirectory, "page");
    await mkdir(binDirectory, { recursive: true });
    const originalMode = (await stat(builtMain)).mode;
    await chmod(builtMain, 0o755);
    await symlink(builtMain, binPath);

    const environment = {
      ...process.env,
      HOME: isolatedHome,
      XDG_CONFIG_HOME: path.join(isolatedHome, "config"),
      PAGE_API_URL: undefined,
    };
    try {
      const help = spawnSync(binPath, ["--help"], {
        encoding: "utf8",
        env: environment,
      });
      const version = spawnSync(binPath, ["--version"], {
        encoding: "utf8",
        env: environment,
      });
      const command = spawnSync(
        binPath,
        ["config", "get", "api-url", "--json"],
        { encoding: "utf8", env: environment },
      );

      expect(help).toMatchObject({ status: 0, stderr: "" });
      expect(help.stdout).toContain("Usage: page [options] [command]");
      const packageManifest = JSON.parse(
        await readFile(path.join(packageDirectory, "package.json"), "utf8"),
      ) as { version: string };
      expect(version).toMatchObject({
        status: 0,
        stdout: `${packageManifest.version}\n`,
        stderr: "",
      });
      expect(command).toMatchObject({ status: 0, stderr: "" });
      expect(JSON.parse(command.stdout)).toEqual({
        ok: true,
        data: {
          key: "api-url",
          value: "http://localhost:3000",
          source: "default",
        },
      });
    } finally {
      await chmod(builtMain, originalMode & 0o777);
    }
  });

  it("reports a bumped version from an installed package fixture", async () => {
    const fixtureRoot = await mkdtemp(
      path.join(tmpdir(), "page-version-fixture-"),
    );
    try {
      await cp(
        path.join(packageDirectory, "dist"),
        path.join(fixtureRoot, "dist"),
        { recursive: true },
      );
      await symlink(
        path.join(packageDirectory, "node_modules"),
        path.join(fixtureRoot, "node_modules"),
      );
      await writeFile(
        path.join(fixtureRoot, "package.json"),
        `${JSON.stringify({ type: "module", version: "9.8.7-fixture" })}\n`,
      );

      const version = spawnSync(
        process.execPath,
        [path.join(fixtureRoot, "dist", "main.js"), "--version"],
        { encoding: "utf8", env: process.env },
      );
      expect(version).toMatchObject({
        status: 0,
        stdout: "9.8.7-fixture\n",
        stderr: "",
      });
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("does not execute main when the compiled entrypoint is imported", () => {
    const imported = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `await import(${JSON.stringify(pathToFileURL(builtMain).href)}); process.stdout.write("imported\\n");`,
      ],
      { encoding: "utf8", env: process.env },
    );

    expect(imported).toMatchObject({
      status: 0,
      stdout: "imported\n",
      stderr: "",
    });
  });

  it.each([
    [["help"], "Usage: page [options] [command]"],
    [["help", "list"], "Usage: page list [options]"],
    [["--help"], "Usage: page [options] [command]"],
    [["list", "--help"], "Usage: page list [options]"],
  ])(
    "handles built help argv %j without creating config",
    (argv, expectedUsage) => {
      const result = spawnSync(process.execPath, [builtMain, ...argv], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: isolatedHome,
          XDG_CONFIG_HOME: path.join(isolatedHome, "config"),
        },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(expectedUsage);
      expect(result.stderr).toBe("");
      expect(existsSync(path.join(isolatedHome, "config", "openpage"))).toBe(
        false,
      );
    },
  );

  it("includes the page bin and compiled runtime in a package dry run", () => {
    const output = execFileSync("pnpm", ["pack", "--dry-run"], {
      cwd: packageDirectory,
      encoding: "utf8",
      env: process.env,
    });
    expect(output).toContain("dist/main.js");
    expect(output).toContain("@static-html-publishing/cli");
  });
});
