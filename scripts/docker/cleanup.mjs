import { readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { run } from "./command.mjs";
import { assertSmokeState, ownershipLabel } from "./smoke-state.mjs";

const workspace = fileURLToPath(new URL("../../", import.meta.url));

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

assertSmokeState(state, { workspace });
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
    "--file",
    "compose.yaml",
    "--file",
    "scripts/docker/compose.smoke.yaml",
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
  const label = ownershipLabel(runId);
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

function optionValue(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}
