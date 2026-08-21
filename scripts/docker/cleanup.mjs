import { readFile, rm } from "node:fs/promises";

import { run } from "./command.mjs";

const stateFile =
  process.env.OPENPAGE_DOCKER_SMOKE_STATE ?? optionValue("--state-file");

if (stateFile === undefined) {
  console.log("No Docker smoke state file was configured; nothing to clean");
  process.exit(0);
}

let state;
try {
  state = JSON.parse(await readFile(stateFile, "utf8"));
} catch (error) {
  if (error?.code === "ENOENT") {
    console.log("No Docker smoke state exists; nothing to clean");
    process.exit(0);
  }
  throw error;
}

assertState(state);
for (const container of state.extraContainers) {
  await run("docker", ["rm", "--force", container], {
    allowFailure: true,
    echo: true,
  });
}
await run(
  "docker",
  [
    "compose",
    "--project-name",
    state.project,
    "down",
    "--volumes",
    "--remove-orphans",
  ],
  {
    cwd: state.workspace,
    env: { ...process.env, ...state.composeEnv },
    allowFailure: true,
    echo: true,
  },
);
for (const volume of state.extraVolumes) {
  await run("docker", ["volume", "rm", volume], {
    allowFailure: true,
    echo: true,
  });
}
await run("docker", ["image", "rm", "--force", state.image], {
  allowFailure: true,
  echo: true,
});
await assertNoOwnedResources(state.runId);
await rm(stateFile, { force: true });
console.log(`Removed Docker resources owned by ${state.runId}`);

async function assertNoOwnedResources(runId) {
  const label = `io.openpage.docker-smoke.run=${runId}`;
  const checks = [
    ["container", ["ps", "--all", "--quiet", "--filter", `label=${label}`]],
    ["network", ["network", "ls", "--quiet", "--filter", `label=${label}`]],
    ["volume", ["volume", "ls", "--quiet", "--filter", `label=${label}`]],
  ];
  for (const [kind, args] of checks) {
    const result = await run("docker", args);
    if (result.stdout.trim() !== "") {
      throw new Error(
        `Cleanup left an owned Docker ${kind}: ${result.stdout.trim()}`,
      );
    }
  }
}

function assertState(value) {
  if (
    typeof value !== "object" ||
    value === null ||
    !/^[a-z0-9][a-z0-9_-]{7,80}$/.test(value.runId) ||
    typeof value.project !== "string" ||
    typeof value.image !== "string" ||
    typeof value.workspace !== "string" ||
    typeof value.composeEnv !== "object" ||
    !Array.isArray(value.extraContainers) ||
    !Array.isArray(value.extraVolumes)
  ) {
    throw new Error("Docker smoke state file is invalid");
  }
  if (
    value.project !== value.runId ||
    value.image !== `openpage-server-smoke:${value.runId}` ||
    value.composeEnv.OPENPAGE_RUN_ID !== value.runId ||
    value.composeEnv.OPENPAGE_IMAGE !== value.image ||
    !value.extraContainers.every((name) =>
      name.startsWith(`${value.runId}-`),
    ) ||
    !value.extraVolumes.every((name) => name.startsWith(`${value.runId}-`))
  ) {
    throw new Error("Docker smoke state ownership identity is inconsistent");
  }
}

function optionValue(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}
