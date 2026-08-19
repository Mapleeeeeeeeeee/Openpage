import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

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

  it.each([
    [["help"], "Usage: page [options] [command]"],
    [["help", "list"], "Usage: page list [options]"],
    [["--help"], "Usage: page [options] [command]"],
    [["list", "--help"], "Usage: page list [options]"],
  ])("handles built help argv %j without creating config", (argv, expectedUsage) => {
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
    expect(
      existsSync(path.join(isolatedHome, "config", "openpage")),
    ).toBe(false);
  });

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
