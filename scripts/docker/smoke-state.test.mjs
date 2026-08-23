import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertSmokeState,
  createSmokeState,
  DOCKER_SMOKE_OWNERSHIP_LABEL,
  DOCKER_SMOKE_STATE_SCHEMA_VERSION,
  ownedResourceName,
  ownershipLabel,
} from "./smoke-state.mjs";

const runId = "openpage-1234-012345abcdef";
const workspace = "/opt/openpage";
const repositoryWorkspace = fileURLToPath(new URL("../../", import.meta.url));
const execFileAsync = promisify(execFile);

test("smoke state factory creates a strict run-owned state", () => {
  const state = createSmokeState({ runId, workspace });
  assert.equal(state.schemaVersion, DOCKER_SMOKE_STATE_SCHEMA_VERSION);
  assert.equal(state.project, runId);
  assert.equal(state.composeEnv.OPENPAGE_RUN_ID, runId);
  assert.equal(assertSmokeState(state, { workspace }), state);
  assert.equal(
    ownershipLabel(runId),
    `${DOCKER_SMOKE_OWNERSHIP_LABEL}=${runId}`,
  );
});

test("strict validator rejects state mutations before cleanup", () => {
  const mutations = [
    ["wrong schema version", (state) => (state.schemaVersion += 1)],
    ["foreign project", (state) => (state.project = `${runId}-foreign`)],
    ["foreign image", (state) => (state.image = "openpage-server:latest")],
    ["foreign workspace", (state) => (state.workspace = "/tmp/foreign")],
    ["relative workspace", (state) => (state.workspace = "relative")],
    ["unexpected state key", (state) => (state.unexpected = true)],
    [
      "unexpected compose environment key",
      (state) => (state.composeEnv.COMPOSE_FILE = "/tmp/foreign.yaml"),
    ],
    [
      "changed compose identity",
      (state) => (state.composeEnv.OPENPAGE_RUN_ID = "openpage-9-aaaaaaaaaaaa"),
    ],
    [
      "foreign container",
      (state) => state.extraContainers.push("another-run-container"),
    ],
    [
      "foreign volume",
      (state) => state.extraVolumes.push("another-run-volume"),
    ],
    [
      "duplicate resource",
      (state) =>
        state.extraContainers.push(
          ownedResourceName(runId, "caddy"),
          ownedResourceName(runId, "caddy"),
        ),
    ],
  ];

  for (const [description, mutate] of mutations) {
    const state = structuredClone(createSmokeState({ runId, workspace }));
    mutate(state);
    assert.throws(
      () => assertSmokeState(state, { workspace }),
      /Docker smoke state file is invalid/u,
      description,
    );
  }
});

test("owned resource names accept only the current run and safe suffixes", () => {
  assert.equal(
    ownedResourceName(runId, "same-origin-data"),
    `${runId}-same-origin-data`,
  );
  for (const suffix of ["", "../foreign", "_foreign", "foreign_name"]) {
    assert.throws(
      () => ownedResourceName(runId, suffix),
      /resource suffix is invalid/u,
    );
  }
  assert.throws(
    () => ownedResourceName("foreign-run", "caddy"),
    /state file is invalid/u,
  );
});

test("cleanup issues destructive commands only for resources owned by its state run", async () => {
  const fixtureRoot = await mkdtemp(
    path.join(tmpdir(), "openpage-cleanup-test-"),
  );
  try {
    const stateFile = path.join(fixtureRoot, "state.json");
    const commandLog = path.join(fixtureRoot, "docker-commands.jsonl");
    const docker = path.join(fixtureRoot, "docker");
    const state = createSmokeState({ runId, workspace: repositoryWorkspace });
    const container = ownedResourceName(runId, "caddy");
    const volume = ownedResourceName(runId, "same-origin-data");
    state.extraContainers.push(container);
    state.extraVolumes.push(volume);
    await writeFile(stateFile, `${JSON.stringify(state)}\n`);
    await writeFile(
      docker,
      `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(process.env.DOCKER_COMMAND_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");\n`,
    );
    await chmod(docker, 0o700);

    await execFileAsync(
      process.execPath,
      [
        fileURLToPath(new URL("cleanup.mjs", import.meta.url)),
        "--state-file",
        stateFile,
      ],
      {
        env: {
          ...process.env,
          DOCKER_COMMAND_LOG: commandLog,
          PATH: `${fixtureRoot}:${process.env.PATH ?? ""}`,
        },
      },
    );

    const commands = (await readFile(commandLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(commands.slice(0, 4), [
      ["rm", "--force", container],
      [
        "compose",
        "--file",
        "compose.yaml",
        "--file",
        "scripts/docker/compose.smoke.yaml",
        "--project-name",
        runId,
        "down",
        "--volumes",
        "--remove-orphans",
      ],
      ["volume", "rm", volume],
      ["image", "rm", "--force", state.image],
    ]);
    assert.equal(commands.length, 7);
    for (const command of commands) {
      assert.doesNotMatch(command.join(" "), /foreign/u);
    }
    await assert.rejects(readFile(stateFile, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("cleanup rejects foreign state before invoking Docker", async () => {
  const fixtureRoot = await mkdtemp(
    path.join(tmpdir(), "openpage-cleanup-reject-test-"),
  );
  try {
    const stateFile = path.join(fixtureRoot, "state.json");
    const commandLog = path.join(fixtureRoot, "docker-commands.jsonl");
    const docker = path.join(fixtureRoot, "docker");
    const state = createSmokeState({ runId, workspace: repositoryWorkspace });
    state.extraContainers.push("foreign-run-caddy");
    await writeFile(stateFile, `${JSON.stringify(state)}\n`);
    await writeFile(
      docker,
      `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(process.env.DOCKER_COMMAND_LOG, "called\\n");\n`,
    );
    await chmod(docker, 0o700);

    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          fileURLToPath(new URL("cleanup.mjs", import.meta.url)),
          "--state-file",
          stateFile,
        ],
        {
          env: {
            ...process.env,
            DOCKER_COMMAND_LOG: commandLog,
            PATH: `${fixtureRoot}:${process.env.PATH ?? ""}`,
          },
        },
      ),
      (error) => {
        assert.match(error.stderr, /Docker smoke state file is invalid/u);
        return true;
      },
    );
    await assert.rejects(readFile(commandLog, "utf8"), { code: "ENOENT" });
    assert.equal(JSON.parse(await readFile(stateFile, "utf8")).runId, runId);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});
