import path from "node:path";

export const DOCKER_SMOKE_STATE_SCHEMA_VERSION = 1;
export const DOCKER_SMOKE_OWNERSHIP_LABEL = "io.openpage.docker-smoke.run";

const STATE_KEYS = [
  "composeEnv",
  "extraContainers",
  "extraVolumes",
  "image",
  "project",
  "runId",
  "schemaVersion",
  "workspace",
];
const COMPOSE_ENV_KEYS = [
  "OPENPAGE_ARTIFACT_BIND",
  "OPENPAGE_ARTIFACT_PORT",
  "OPENPAGE_ARTIFACT_PUBLIC_BASE_URL",
  "OPENPAGE_IMAGE",
  "OPENPAGE_MANAGEMENT_BIND",
  "OPENPAGE_MANAGEMENT_PORT",
  "OPENPAGE_MANAGEMENT_PUBLIC_URL",
  "OPENPAGE_METRICS_BIND",
  "OPENPAGE_METRICS_PORT",
  "OPENPAGE_RUN_ID",
];
const RUN_ID_PATTERN = /^openpage-[1-9][0-9]*-[a-f0-9]{12}$/u;
const RESOURCE_SUFFIX_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;

export function createSmokeState({ runId, workspace }) {
  assertRunId(runId);
  assertWorkspace(workspace);
  const image = `openpage-server-smoke:${runId}`;
  const state = {
    schemaVersion: DOCKER_SMOKE_STATE_SCHEMA_VERSION,
    runId,
    project: runId,
    image,
    workspace,
    composeEnv: {
      OPENPAGE_IMAGE: image,
      OPENPAGE_RUN_ID: runId,
      OPENPAGE_MANAGEMENT_PUBLIC_URL: "http://publisher.example.test",
      OPENPAGE_ARTIFACT_PUBLIC_BASE_URL: "http://pages.example.test",
      OPENPAGE_MANAGEMENT_BIND: "127.0.0.1",
      OPENPAGE_MANAGEMENT_PORT: "0",
      OPENPAGE_ARTIFACT_BIND: "127.0.0.1",
      OPENPAGE_ARTIFACT_PORT: "0",
      OPENPAGE_METRICS_BIND: "127.0.0.1",
      OPENPAGE_METRICS_PORT: "0",
    },
    extraContainers: [],
    extraVolumes: [],
  };
  return assertSmokeState(state, { workspace });
}

export function assertSmokeState(value, { workspace } = {}) {
  if (!isRecord(value) || !hasExactKeys(value, STATE_KEYS)) invalid();
  if (value.schemaVersion !== DOCKER_SMOKE_STATE_SCHEMA_VERSION) invalid();
  assertRunId(value.runId);
  assertWorkspace(value.workspace);
  if (workspace !== undefined && value.workspace !== workspace) invalid();

  const expectedImage = `openpage-server-smoke:${value.runId}`;
  if (value.project !== value.runId || value.image !== expectedImage) invalid();
  if (!isRecord(value.composeEnv)) invalid();
  if (!hasExactKeys(value.composeEnv, COMPOSE_ENV_KEYS)) invalid();

  const expected = createExpectedComposeEnv(value.runId, expectedImage);
  for (const key of COMPOSE_ENV_KEYS) {
    if (value.composeEnv[key] !== expected[key]) invalid();
  }

  assertOwnedNames(value.extraContainers, value.runId);
  assertOwnedNames(value.extraVolumes, value.runId);
  return value;
}

export function ownedResourceName(runId, suffix) {
  assertRunId(runId);
  if (typeof suffix !== "string" || !RESOURCE_SUFFIX_PATTERN.test(suffix)) {
    throw new Error("Docker smoke resource suffix is invalid");
  }
  return `${runId}-${suffix}`;
}

export function ownershipLabel(runId) {
  assertRunId(runId);
  return `${DOCKER_SMOKE_OWNERSHIP_LABEL}=${runId}`;
}

function createExpectedComposeEnv(runId, image) {
  return {
    OPENPAGE_IMAGE: image,
    OPENPAGE_RUN_ID: runId,
    OPENPAGE_MANAGEMENT_PUBLIC_URL: "http://publisher.example.test",
    OPENPAGE_ARTIFACT_PUBLIC_BASE_URL: "http://pages.example.test",
    OPENPAGE_MANAGEMENT_BIND: "127.0.0.1",
    OPENPAGE_MANAGEMENT_PORT: "0",
    OPENPAGE_ARTIFACT_BIND: "127.0.0.1",
    OPENPAGE_ARTIFACT_PORT: "0",
    OPENPAGE_METRICS_BIND: "127.0.0.1",
    OPENPAGE_METRICS_PORT: "0",
  };
}

function assertOwnedNames(value, runId) {
  if (
    !Array.isArray(value) ||
    new Set(value).size !== value.length ||
    !value.every(
      (name) =>
        typeof name === "string" &&
        name.startsWith(`${runId}-`) &&
        RESOURCE_SUFFIX_PATTERN.test(name.slice(runId.length + 1)),
    )
  ) {
    invalid();
  }
}

function assertRunId(value) {
  if (typeof value !== "string" || !RUN_ID_PATTERN.test(value)) invalid();
}

function assertWorkspace(value) {
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    path.normalize(value) !== value
  ) {
    invalid();
  }
}

function hasExactKeys(value, expected) {
  return (
    Object.keys(value).sort().join("\0") === [...expected].sort().join("\0")
  );
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid() {
  throw new Error("Docker smoke state file is invalid");
}
