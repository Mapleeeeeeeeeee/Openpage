import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runCli, type RunCliDependencies } from "../src/cli.js";
import { CliError } from "../src/cli-error.js";
import type { CommandHandlers } from "../src/commands/command-handlers.js";
import { ConfigStore } from "../src/config/config-store.js";
import type { CommandSuccess } from "../src/output/renderer.js";

const SITE_ID = "550e8400-e29b-41d4-a716-446655440000";
const INPUT_URL = `https://old.example/s/${SITE_ID}/`;
const CANONICAL_URL = `https://pages.example/s/${SITE_ID}/`;
const temporaryDirectories: string[] = [];

function success(label = "Done"): CommandSuccess {
  return {
    data: { label },
    humanLines: [label],
    artifactUrl: CANONICAL_URL,
  };
}

function handlers(): CommandHandlers {
  return {
    deploy: vi.fn(async () => success("Deployed")),
    list: vi.fn(async () => success("Listed")),
    auditList: vi.fn(async () => success("Audit listed")),
    show: vi.fn(async () => success("Shown")),
    history: vi.fn(async () => success("History")),
    rollback: vi.fn(async () => success("Rolled back")),
    retention: vi.fn(async () => success("Retention updated")),
    restore: vi.fn(async () => success("Restored")),
    delete: vi.fn(async () => success("Deleted")),
    resolveOpen: vi.fn(async () => ({ artifactUrl: CANONICAL_URL })),
  };
}

function buffer() {
  let text = "";
  return {
    output: { write: (chunk: string) => (text += chunk) },
    text: () => text,
  };
}

async function run(
  argv: readonly string[],
  overrides: RunCliDependencies = {},
) {
  const stdout = buffer();
  const stderr = buffer();
  const commandHandlers = overrides.handlers ?? handlers();
  const configRoot = await mkdtemp(path.join(tmpdir(), "page-cli-test-"));
  temporaryDirectories.push(configRoot);
  const exitCode = await runCli(argv, {
    handlers: commandHandlers,
    configStore:
      overrides.configStore ??
      new ConfigStore({ configDirectory: path.join(configRoot, "config") }),
    browserLauncher: overrides.browserLauncher,
    credentialProvider: overrides.credentialProvider,
    stdout: stdout.output,
    stderr: stderr.output,
    cwd: overrides.cwd,
    environment: overrides.environment ?? {},
    signalContext: overrides.signalContext,
    now: overrides.now,
  });
  return {
    exitCode,
    stdout: stdout.text(),
    stderr: stderr.text(),
    handlers: commandHandlers,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("page command grammar", () => {
  it("passes canonical audit filters to a one-page handler", async () => {
    const commandHandlers = handlers();
    const now = Date.parse("2026-08-21T00:00:00.000Z");
    const result = await run(
      [
        "audit",
        "list",
        "--since",
        "24h",
        "--resource",
        SITE_ID,
        "--outcome",
        "failed",
        "--limit",
        "500",
        "--json",
      ],
      { handlers: commandHandlers, now: () => now },
    );

    expect(result.exitCode).toBe(0);
    expect(commandHandlers.auditList).toHaveBeenCalledWith(
      expect.objectContaining({
        filter: {
          since: now - 86_400_000,
          action: null,
          resourceId: SITE_ID,
          outcome: "failed",
          limit: 500,
          cursor: null,
        },
      }),
    );
  });
  it.each([
    ["before", ["--json", "list"]],
    ["after", ["list", "--json"]],
  ] as const)(
    "accepts global output options %s the command",
    async (_name, argv) => {
      const result = await run(argv);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        ok: true,
        data: { label: "Listed" },
      });
      expect(result.stderr).toBe("");
    },
  );

  it("does not interpret values after -- as global options", async () => {
    const commandHandlers = handlers();
    const result = await run(["deploy", "--", "--json"], {
      handlers: commandHandlers,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("Deployed\n");
    expect(commandHandlers.deploy).toHaveBeenCalledWith(
      expect.objectContaining({ path: "--json" }),
    );
  });

  it.each([
    ["duplicate JSON", ["list", "--json", "--json"]],
    [
      "duplicate API URL",
      [
        "list",
        "--api-url",
        "https://one.example",
        "--api-url=https://two.example",
      ],
    ],
    ["mixed output", ["open", SITE_ID, "--json", "--quiet"]],
  ])("rejects %s before a handler runs", async (_name, argv) => {
    const commandHandlers = handlers();
    const result = await run(argv, { handlers: commandHandlers });
    expect(result.exitCode).toBe(2);
    expect(
      Object.values(commandHandlers).every(
        (handler) => handler.mock.calls.length === 0,
      ),
    ).toBe(true);
  });

  it.each([
    [
      "spaced values",
      ["list", "--api-url", "--api-url", "https://api.example", "--json"],
    ],
    [
      "equals and spaced values",
      [
        "list",
        "--api-url=https://one.example",
        "--api-url",
        "https://two.example",
        "--json",
      ],
    ],
  ])(
    "reports duplicate API URL for %s without remote work",
    async (_name, argv) => {
      const commandHandlers = handlers();
      const result = await run(argv, { handlers: commandHandlers });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        ok: false,
        error: {
          code: "USAGE_ERROR",
          message: "--api-url may only be provided once.",
          details: {},
        },
      });
      expect(
        Object.values(commandHandlers).every(
          (handler) => handler.mock.calls.length === 0,
        ),
      ).toBe(true);
    },
  );

  it.each([
    ["update name", ["deploy", "site.zip", "--to", SITE_ID, "--name", "x"]],
    ["update days", ["deploy", "site.zip", "--to", SITE_ID, "--days", "30"]],
    ["update forever", ["deploy", "site.zip", "--to", SITE_ID, "--forever"]],
    ["force without target", ["deploy", "site.zip", "--force"]],
    [
      "retention ambiguity",
      ["retention", SITE_ID, "--days", "30", "--forever"],
    ],
    ["retention missing policy", ["retention", SITE_ID]],
    ["delete without yes", ["delete", SITE_ID]],
    ["quiet list", ["list", "--quiet"]],
    [
      "config API override",
      ["config", "get", "api-url", "--api-url", "https://x.example"],
    ],
  ])("returns usage error without remote work for %s", async (_name, argv) => {
    const commandHandlers = handlers();
    const result = await run([...argv, "--json"], {
      handlers: commandHandlers,
    });
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "USAGE_ERROR", details: {} },
    });
    expect(result.stderr).toBe("");
    expect(
      Object.values(commandHandlers).every(
        (handler) => handler.mock.calls.length === 0,
      ),
    ).toBe(true);
  });

  it("passes normalized create options to the deploy boundary", async () => {
    const commandHandlers = handlers();
    const result = await run(
      [
        "deploy",
        "dist",
        "--name",
        "Report",
        "--label",
        "First",
        "--days",
        "30",
        "--api-url",
        "https://api.example/",
      ],
      { handlers: commandHandlers },
    );
    expect(result.exitCode).toBe(0);
    expect(commandHandlers.deploy).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "dist",
        name: "Report",
        label: "First",
        retention: { mode: "finite", days: 30 },
        force: false,
        apiUrl: "https://api.example",
        cwd: expect.any(String),
      }),
    );
  });

  it("passes a normalized URL target and force to update", async () => {
    const commandHandlers = handlers();
    const result = await run(
      ["deploy", "site.zip", "--to", INPUT_URL, "--force", "--forever"],
      { handlers: commandHandlers },
    );
    expect(result.exitCode).toBe(2);
    expect(commandHandlers.deploy).not.toHaveBeenCalled();

    const valid = await run(
      ["deploy", "site.zip", "--to", INPUT_URL, "--force", "--label", "Fix"],
      { handlers: commandHandlers },
    );
    expect(valid.exitCode).toBe(0);
    expect(commandHandlers.deploy).toHaveBeenCalledWith(
      expect.objectContaining({
        target: {
          kind: "artifact-url",
          slug: SITE_ID,
          origin: "https://old.example",
        },
        force: true,
        label: "Fix",
      }),
    );
  });

  it("validates version and retention boundaries locally", async () => {
    for (const argv of [
      ["rollback", SITE_ID, "0"],
      ["rollback", SITE_ID, "1.5"],
      ["retention", SITE_ID, "--days", "0"],
      ["retention", SITE_ID, "--days", "366"],
    ]) {
      const result = await run(argv);
      expect(result.exitCode).toBe(2);
    }
  });

  it("requires an exact config key", async () => {
    const result = await run(["config", "get", "token", "--json"]);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: { code: "USAGE_ERROR" },
    });
  });

  it("rejects an invalid config URL as a usage error", async () => {
    const result = await run([
      "config",
      "set",
      "api-url",
      "file:///tmp/server",
      "--json",
    ]);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: { code: "INVALID_API_URL" },
    });
  });

  it("requires a command", async () => {
    const result = await run(["--json"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      error: {
        code: "USAGE_ERROR",
        message: "A command is required.",
        details: {},
      },
    });
    expect(result.stdout).not.toContain("outputHelp");
  });

  it("reports the same stable no-command message in human mode", async () => {
    const result = await run([]);
    expect(result).toEqual(
      expect.objectContaining({
        exitCode: 2,
        stdout: "",
        stderr: "USAGE_ERROR: A command is required.\n",
      }),
    );
    expect(result.stderr).not.toContain("outputHelp");
  });
});

describe("page output and error contracts", () => {
  it("keeps parse failures as one pure JSON document", async () => {
    const result = await run(["unknown", "--json"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "USAGE_ERROR", details: {} },
    });
  });

  it.each([
    ["spaced", ["list", "--api-url", "--json"]],
    ["equals", ["list", "--api-url=", "--json"]],
    ["option-token", ["list", "--api-url", "--forever", "--json"]],
  ] as const)(
    "does not consume JSON output mode when API URL has a missing %s value",
    async (_form, argv) => {
      const commandHandlers = handlers();
      const result = await run(argv, { handlers: commandHandlers });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        ok: false,
        error: {
          code: "USAGE_ERROR",
          message: "--api-url requires a value.",
          details: {},
        },
      });
      expect(
        Object.values(commandHandlers).every(
          (handler) => handler.mock.calls.length === 0,
        ),
      ).toBe(true);
    },
  );

  it("keeps quiet failure stdout empty when API URL has no value", async () => {
    const result = await run(["open", SITE_ID, "--api-url", "--quiet"]);
    expect(result).toEqual(
      expect.objectContaining({
        exitCode: 2,
        stdout: "",
        stderr: "USAGE_ERROR: --api-url requires a value.\n",
      }),
    );
  });

  it("uses quiet output only for a successful canonical URL", async () => {
    const result = await run(["deploy", "site.zip", "--quiet"]);
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: `${CANONICAL_URL}\n`,
      stderr: "",
    });
  });

  it.each([
    ["INTERRUPTED", 1],
    ["USAGE_ERROR", 2],
    ["SITE_NOT_FOUND", 3],
    ["STALE_DEPLOYMENT", 4],
    ["AUTHENTICATION_REQUIRED", 5],
    ["NETWORK_ERROR", 6],
    ["MALFORMED_RESPONSE", 7],
    ["BROWSER_OPEN_FAILED", 8],
  ] as const)(
    "maps typed error %s to exit category %s",
    async (code, exitCode) => {
      const commandHandlers = handlers();
      commandHandlers.list = vi.fn(async () => {
        throw new CliError(code, "Failed");
      });
      const result = await run(["list", "--json"], {
        handlers: commandHandlers,
      });
      expect(result.exitCode).toBe(exitCode);
      expect(JSON.parse(result.stdout)).toEqual({
        ok: false,
        error: {
          code,
          message: "Failed",
          details: {},
        },
      });
    },
  );

  it("maps unexpected handler failures to internal error without leaking details", async () => {
    const commandHandlers = handlers();
    commandHandlers.list = vi.fn(async () => {
      throw new Error("secret internal path");
    });
    const result = await run(["list", "--json"], {
      handlers: commandHandlers,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("secret internal path");
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: { code: "INTERNAL_ERROR", details: {} },
    });
  });

  it("keeps quiet failure stdout empty", async () => {
    const commandHandlers = handlers();
    commandHandlers.deploy = vi.fn(async () => {
      throw new CliError("NETWORK_ERROR", "Cannot connect");
    });
    const result = await run(["deploy", "site.zip", "--quiet"], {
      handlers: commandHandlers,
    });
    expect(result).toMatchObject({
      exitCode: 6,
      stdout: "",
      stderr: "NETWORK_ERROR: Cannot connect\n",
    });
  });
});

describe("page open", () => {
  it.each(["human", "quiet"] as const)(
    "opens only the canonical API URL in %s mode",
    async (mode) => {
      const opened: string[] = [];
      const result = await run(
        ["open", INPUT_URL, ...(mode === "quiet" ? ["--quiet"] : [])],
        {
          browserLauncher: {
            async openArtifact(url) {
              opened.push(url);
            },
          },
        },
      );
      expect(result.exitCode).toBe(0);
      expect(opened).toEqual([CANONICAL_URL]);
      expect(result.stdout).toBe(
        mode === "quiet" ? `${CANONICAL_URL}\n` : `Opened ${CANONICAL_URL}\n`,
      );
    },
  );

  it("returns data without launching a browser in JSON mode", async () => {
    const opened: string[] = [];
    const result = await run(["open", INPUT_URL, "--json"], {
      browserLauncher: {
        async openArtifact(url) {
          opened.push(url);
        },
      },
    });
    expect(opened).toEqual([]);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      data: { artifactUrl: CANONICAL_URL, opened: false },
    });
  });

  it("reports browser rejection as exit 8", async () => {
    const result = await run(["open", SITE_ID, "--json"], {
      browserLauncher: {
        async openArtifact() {
          throw new CliError("BROWSER_OPEN_FAILED", "No browser");
        },
      },
    });
    expect(result.exitCode).toBe(0);

    const human = await run(["open", SITE_ID], {
      browserLauncher: {
        async openArtifact() {
          throw new CliError("BROWSER_OPEN_FAILED", "No browser");
        },
      },
    });
    expect(human).toMatchObject({
      exitCode: 8,
      stdout: "",
      stderr: "BROWSER_OPEN_FAILED: No browser\n",
    });
  });
});

describe("page config", () => {
  it("supports set, get, list, unset, and missing unset", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "page-config-journey-"));
    temporaryDirectories.push(root);
    const configStore = new ConfigStore({
      configDirectory: path.join(root, "config"),
    });

    const set = await run(
      ["config", "set", "api-url", "https://pages.example/", "--json"],
      { configStore },
    );
    expect(JSON.parse(set.stdout)).toEqual({
      ok: true,
      data: { key: "api-url", value: "https://pages.example" },
    });

    const get = await run(["config", "get", "api-url", "--json"], {
      configStore,
    });
    expect(JSON.parse(get.stdout)).toMatchObject({
      data: {
        key: "api-url",
        value: "https://pages.example",
        source: "user",
      },
    });

    const list = await run(["config", "list", "--json"], { configStore });
    expect(JSON.parse(list.stdout)).toMatchObject({
      data: {
        values: {
          "api-url": {
            stored: "https://pages.example",
            effective: "https://pages.example",
            source: "user",
          },
        },
      },
    });

    const unset = await run(["config", "unset", "api-url", "--json"], {
      configStore,
    });
    expect(JSON.parse(unset.stdout)).toMatchObject({
      data: { removed: true },
    });
    const again = await run(["config", "unset", "api-url", "--json"], {
      configStore,
    });
    expect(JSON.parse(again.stdout)).toMatchObject({
      data: { removed: false },
    });
  });

  it("shows the effective environment URL while preserving stored user value", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "page-config-precedence-"));
    temporaryDirectories.push(root);
    const configStore = new ConfigStore({
      configDirectory: path.join(root, "config"),
    });
    await configStore.setApiUrl("https://user.example");
    const result = await run(["config", "list", "--json"], {
      configStore,
      environment: { PAGE_API_URL: "https://env.example" },
    });
    expect(JSON.parse(result.stdout)).toMatchObject({
      data: {
        values: {
          "api-url": {
            stored: "https://user.example",
            effective: "https://env.example",
            source: "environment",
          },
        },
      },
    });
  });

  it("rejects an empty environment value instead of falling back", async () => {
    const result = await run(["config", "get", "api-url", "--json"], {
      environment: { PAGE_API_URL: "" },
    });
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: { code: "INVALID_API_URL" },
    });
  });
});

describe("page bootstrap", () => {
  it("connects remote commands and classifies an unreachable API as transport failure", async () => {
    const stdout = buffer();
    const stderr = buffer();
    const configRoot = await mkdtemp(path.join(tmpdir(), "page-unwired-"));
    temporaryDirectories.push(configRoot);
    const fetchTransport = vi.fn<
      NonNullable<RunCliDependencies["fetchTransport"]>
    >(async () => {
      throw new TypeError("simulated connection refusal");
    });

    const exitCode = await runCli(["list", "--json"], {
      stdout: stdout.output,
      stderr: stderr.output,
      environment: {},
      configStore: new ConfigStore({
        configDirectory: path.join(configRoot, "config"),
      }),
      fetchTransport,
    });

    expect(fetchTransport).toHaveBeenCalledOnce();
    expect(exitCode).toBe(6);
    expect(stderr.text()).toBe("");
    expect(JSON.parse(stdout.text())).toEqual({
      ok: false,
      error: {
        code: "NETWORK_ERROR",
        message: "The Management API could not be reached.",
        details: { apiUrl: "http://localhost:3000" },
      },
    });
  });

  it("shows help without invoking handlers or config", async () => {
    const commandHandlers = handlers();
    const result = await run(["--help"], { handlers: commandHandlers });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Deploy and manage static HTML Pages");
    expect(
      Object.values(commandHandlers).every(
        (handler) => handler.mock.calls.length === 0,
      ),
    ).toBe(true);
  });

  it.each([
    ["explicit root help", ["help"], "Usage: page [options] [command]"],
    ["explicit command help", ["help", "list"], "Usage: page list [options]"],
    ["root help flag", ["--help"], "Usage: page [options] [command]"],
    ["command help flag", ["list", "--help"], "Usage: page list [options]"],
  ])(
    "%s exits successfully without config, API, or browser work",
    async (_name, argv, expectedUsage) => {
      const commandHandlers = handlers();
      const configRoot = await mkdtemp(
        path.join(tmpdir(), "page-help-config-"),
      );
      temporaryDirectories.push(configRoot);
      const configStore = new ConfigStore({
        configDirectory: path.join(configRoot, "config"),
      });
      const readConfig = vi.spyOn(configStore, "read");
      const opened: string[] = [];
      const result = await run(argv, {
        handlers: commandHandlers,
        configStore,
        browserLauncher: {
          async openArtifact(url) {
            opened.push(url);
          },
        },
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(expectedUsage);
      expect(result.stderr).toBe("");
      expect(readConfig).not.toHaveBeenCalled();
      expect(opened).toEqual([]);
      expect(
        Object.values(commandHandlers).every(
          (handler) => handler.mock.calls.length === 0,
        ),
      ).toBe(true);
    },
  );

  it("renders one interrupted error and preserves the signal exit code", async () => {
    const controller = new AbortController();
    const commandHandlers = handlers();
    commandHandlers.list = vi.fn(async () => {
      controller.abort();
      throw new DOMException("Interrupted", "AbortError");
    });
    const result = await run(["list", "--json"], {
      handlers: commandHandlers,
      signalContext: {
        signal: controller.signal,
        interruptedExitCode: () => (controller.signal.aborted ? 130 : null),
      },
    });
    expect(result.exitCode).toBe(130);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: { code: "INTERRUPTED" },
    });
  });
});
