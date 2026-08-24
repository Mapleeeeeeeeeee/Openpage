import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertExactDeploymentHistory,
  assertRuntimeLicenseDigest,
  assertSanitizedFatalRecords,
  stoppedContainerLoopbackOrigins,
} from "./assertions.mjs";
import { run, runDocker } from "./command.mjs";
import {
  assertSmokeState,
  createSmokeState,
  DOCKER_SMOKE_OWNERSHIP_LABEL,
  ownedResourceName,
  ownershipLabel,
} from "./smoke-state.mjs";

const CADDY_IMAGE =
  "caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d";
const workspace = fileURLToPath(new URL("../../", import.meta.url));
const runId = `openpage-${process.pid}-${randomBytes(6).toString("hex")}`;
const temporaryRoot = await mkdtemp(path.join(tmpdir(), `${runId}-`));
const stateFile =
  process.env.OPENPAGE_DOCKER_SMOKE_STATE ??
  path.join(temporaryRoot, "state.json");
const state = createSmokeState({ runId, workspace });
const { project, image, composeEnv } = state;
const nodeVersion = optionValue("--node-version") ?? "24";

let cleaning = false;
let prerequisitesVerified = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    if (cleaning) return;
    cleaning = true;
    void cleanup().finally(() =>
      process.exit(128 + (signal === "SIGINT" ? 2 : 15)),
    );
  });
}

try {
  await verifyPrerequisites();
  prerequisitesVerified = true;
  await persistState();
  await assertComposePolicy();
  const platform = await nativePlatform();
  await runDocker(
    [
      "buildx",
      "build",
      "--build-arg",
      `NODE_VERSION=${nodeVersion}`,
      "--load",
      "--platform",
      platform,
      "--tag",
      image,
      workspace,
    ],
    { echo: true, capture: false },
  );
  await startServer();
  const container = await serverContainerId();
  await assertRuntimeBoundary(container);
  await waitForHealthy(container);
  const origins = await publishedOrigins();
  const journey = await publishJourney(origins);
  await stopAndRestart(container, origins, journey);
  await caddyJourney(origins, journey);
  await invalidStartupJourney();
  console.log(
    "Docker smoke completed: build, publish, metrics, shutdown, persistence, proxy, invalid startup",
  );
} catch (error) {
  if (prerequisitesVerified) await printDiagnostics();
  throw error;
} finally {
  cleaning = true;
  await cleanup();
  await rm(temporaryRoot, { recursive: true, force: true });
}

function optionValue(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--"))
    throw new Error(`${name} requires a value`);
  return value;
}

async function verifyPrerequisites() {
  await runDocker(["version"]);
  await runDocker(["buildx", "version"]);
  await runDocker(["compose", "version"]);
}

async function assertComposePolicy() {
  const productionResult = await runDocker(
    ["compose", "--file", "compose.yaml", "config", "--format", "json"],
    { cwd: workspace, env: process.env },
  );
  const productionConfig = JSON.parse(productionResult.stdout);
  assert(
    productionConfig.services?.server?.labels?.[
      DOCKER_SMOKE_OWNERSHIP_LABEL
    ] === undefined &&
      productionConfig.volumes?.["openpage-data"]?.labels?.[
        DOCKER_SMOKE_OWNERSHIP_LABEL
      ] === undefined &&
      productionConfig.networks?.default?.labels?.[
        DOCKER_SMOKE_OWNERSHIP_LABEL
      ] === undefined,
    "Production Compose config contains Docker smoke ownership hooks",
  );
  const result = await compose(["config", "--format", "json"]);
  const config = JSON.parse(result.stdout);
  const ports = config.services?.server?.ports;
  assert(
    Array.isArray(ports) && ports.length === 3,
    "Compose must publish exactly three ports",
  );
  for (const port of ports) {
    assert(
      port.host_ip === "127.0.0.1",
      `Port ${port.target} is not bound to host loopback`,
    );
  }
  assert(
    config.services.server.read_only === true,
    "Compose root filesystem is not read-only",
  );
}

async function nativePlatform() {
  const result = await runDocker(["info", "--format", "{{.Architecture}}"]);
  const architecture = result.stdout.trim();
  if (["amd64", "x86_64"].includes(architecture)) return "linux/amd64";
  if (["arm64", "aarch64"].includes(architecture)) return "linux/arm64";
  throw new Error(`Unsupported Docker daemon architecture: ${architecture}`);
}

async function startServer() {
  await compose(["up", "--detach", "--no-build", "server"], { echo: true });
}

async function serverContainerId() {
  const result = await compose(["ps", "--quiet", "server"]);
  const id = result.stdout.trim();
  assert(id !== "", "Compose did not create the Server container");
  return id;
}

async function assertRuntimeBoundary(container) {
  const inspect = await inspectContainer(container);
  assert(
    inspect.Config.User !== "" &&
      inspect.Config.User !== "0" &&
      inspect.Config.User !== "root",
    "Server runs as root",
  );
  assert(
    inspect.HostConfig.ReadonlyRootfs === true,
    "Server root filesystem is writable",
  );
  assert(
    inspect.Config.Labels?.[DOCKER_SMOKE_OWNERSHIP_LABEL] === runId,
    "Server ownership label is missing",
  );
  assert(
    inspect.Mounts.some(
      (mount) => mount.Destination === "/data" && mount.RW === true,
    ),
    "/data is not a writable volume",
  );
  const identity = await runDocker([
    "exec",
    container,
    "node",
    "-e",
    "process.stdout.write(String(process.getuid?.()))",
  ]);
  assert(identity.stdout.trim() !== "0", "Server process UID is root");
  const licenseDigest = await runDocker([
    "exec",
    container,
    "node",
    "-e",
    "const fs=require('node:fs');const crypto=require('node:crypto');process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync('/opt/openpage/LICENSE')).digest('hex'))",
  ]);
  assertRuntimeLicenseDigest(licenseDigest.stdout.trim());
  const rootWrite = await runDocker(
    [
      "exec",
      container,
      "node",
      "-e",
      "require('node:fs').writeFileSync('/opt/openpage/forbidden','x')",
    ],
    { allowFailure: true },
  );
  assert(
    rootWrite.code !== 0,
    "Server could write to its read-only root filesystem",
  );
  await runDocker([
    "exec",
    container,
    "node",
    "-e",
    "require('node:fs').writeFileSync('/data/.smoke-write','ok')",
  ]);
  const forbiddenContent = await runDocker([
    "exec",
    container,
    "node",
    "-e",
    `const fs=require('node:fs');const path=require('node:path');const roots=['/opt/openpage/apps/server/dist','/opt/openpage/apps/server/node_modules'];const forbidden=[];for(const root of roots){const stack=[root];while(stack.length){const current=stack.pop();for(const entry of fs.readdirSync(current,{withFileTypes:true})){const value=path.join(current,entry.name);if(entry.isDirectory()){if(['test','tests','__tests__'].includes(entry.name))forbidden.push(value);else stack.push(value);}else if(root.endsWith('/dist')&&(/\\.d\\.ts(?:\\.map)?$/.test(entry.name)||/\\.js\\.map$/.test(entry.name)))forbidden.push(value);}}}const metadata=['pnpm-lock.yaml','pnpm-workspace.yaml','node_modules/.modules.yaml','node_modules/.package-map.json','node_modules/.pnpm/lock.yaml','node_modules/.pnpm-workspace-state-v1.json'].map(value=>path.join('/opt/openpage/apps/server',value)).filter(fs.existsSync);process.stdout.write(JSON.stringify([...forbidden,...metadata]));`,
  ]);
  assert(
    JSON.parse(forbiddenContent.stdout).length === 0,
    `Runtime image contains development-only paths: ${forbiddenContent.stdout}`,
  );
}

async function waitForHealthy(container) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const inspect = await inspectContainer(container);
    const status = inspect.State.Health?.Status;
    if (status === "healthy") return;
    if (inspect.State.Running !== true)
      throw new Error("Server exited before becoming healthy");
    await delay(500);
  }
  throw new Error("Server did not become healthy within 90 seconds");
}

async function publishedOrigins() {
  return {
    management: await composePort(3000),
    artifact: await composePort(3001),
    metrics: await composePort(9464),
  };
}

async function publishJourney(origins) {
  const health = await request(`${origins.management}/health`);
  assert(health.status === 200, `Health returned ${health.status}`);

  const versionOne = Buffer.from("<!doctype html><p>docker-smoke-v1</p>\n");
  const createForm = new FormData();
  createForm.append("name", "Docker smoke");
  createForm.append("slug", "docker-smoke");
  createForm.append(
    "artifact",
    new Blob([versionOne], { type: "text/html" }),
    "index.html",
  );
  const create = await request(`${origins.management}/api/sites`, {
    method: "POST",
    body: createForm,
  });
  assert(
    create.status === 201,
    `Create returned ${create.status}: ${create.text}`,
  );
  const created = JSON.parse(create.text);
  const versionOneId = created.deployments?.[0]?.id;
  assert(
    typeof versionOneId === "string",
    "Create did not return a deployment ID",
  );
  assertExactDeploymentHistory(created, [
    expectedHtmlDeployment(versionOneId, 1, versionOne.byteLength, true),
  ]);
  assert(
    new URL(created.artifactUrl).hostname === "pages.example.test",
    "Artifact URL uses the wrong hostname",
  );
  const versionOnePath = new URL(created.artifactUrl).pathname;
  const versionOneArtifact = await request(
    `${origins.artifact}${versionOnePath}`,
  );
  assert(
    versionOneArtifact.status === 200,
    `Version 1 Artifact returned ${versionOneArtifact.status}`,
  );
  assert(
    Buffer.from(versionOneArtifact.bytes).equals(versionOne),
    "Version 1 Artifact bytes differ from the returned Artifact URL",
  );

  const versionTwo = Buffer.from(
    "<!doctype html><p>docker-smoke-v2-exact</p>\n",
  );
  const publishForm = new FormData();
  publishForm.append("expectedActiveDeploymentId", created.activeDeploymentId);
  publishForm.append(
    "artifact",
    new Blob([versionTwo], { type: "text/html" }),
    "index.html",
  );
  const publish = await request(
    `${origins.management}/api/sites/${created.id}/deployments`,
    {
      method: "POST",
      body: publishForm,
    },
  );
  assert(
    publish.status === 201,
    `Publish returned ${publish.status}: ${publish.text}`,
  );
  const published = JSON.parse(publish.text);
  const versionTwoId = published.deployments?.[0]?.id;
  assert(
    typeof versionTwoId === "string",
    "Publish did not return a deployment ID",
  );
  assert(versionTwoId !== versionOneId, "Publish reused the deployment ID");
  assertExactDeploymentHistory(published, [
    expectedHtmlDeployment(versionTwoId, 2, versionTwo.byteLength, true),
    expectedHtmlDeployment(versionOneId, 1, versionOne.byteLength, false),
  ]);

  const artifactPath = new URL(published.artifactUrl).pathname;
  const artifact = await request(`${origins.artifact}${artifactPath}`);
  assert(artifact.status === 200, `Artifact returned ${artifact.status}`);
  assert(
    Buffer.from(artifact.bytes).equals(versionTwo),
    "Artifact bytes differ from version 2 upload",
  );

  const shown = await request(`${origins.management}/api/sites/${created.id}`);
  assert(shown.status === 200, `Show returned ${shown.status}`);
  const showBody = JSON.parse(shown.text);
  assert(
    deepEqual(showBody.deployments, published.deployments) &&
      showBody.activeDeploymentId === published.activeDeploymentId,
    "Show changed the exact deployment history returned by publish",
  );
  const stableShow = stableSite(showBody);

  const metrics = await request(`${origins.metrics}/metrics`);
  assert(metrics.status === 200, `Metrics returned ${metrics.status}`);
  for (const series of [
    'page_publish_operations_total{source_kind="html",outcome="succeeded"} 2',
    'page_http_requests_total{plane="management",operation="createSite",method="POST",status_class="2xx",outcome="succeeded"} 1',
    'page_http_requests_total{plane="artifact",operation="getArtifact",method="GET",status_class="2xx",outcome="succeeded"} 2',
  ]) {
    assert(
      metrics.text.includes(series),
      `Metrics omitted causal series: ${series}`,
    );
  }
  for (const origin of [origins.management, origins.artifact]) {
    const isolated = await request(`${origin}/metrics`);
    assert(isolated.status === 404, `${origin} exposed /metrics`);
    assert(
      !isolated.text.includes("# HELP") && !isolated.text.includes("page_"),
      `${origin} leaked Prometheus content`,
    );
  }
  return {
    siteId: created.id,
    artifactPath,
    artifactHash: sha256(versionTwo),
    stableShow,
  };
}

async function stopAndRestart(originalContainer, origins, journey) {
  await compose(["stop", "--timeout", "30", "server"], { echo: true });
  const stopped = await inspectContainer(originalContainer);
  assert(
    stopped.State.ExitCode === 0,
    `SIGTERM exit code was ${stopped.State.ExitCode}`,
  );
  assert(
    stopped.State.ExitCode !== 137 && stopped.State.OOMKilled === false,
    "Server was killed or OOM-killed",
  );
  await assertUnreachable(origins.management);
  await assertUnreachable(origins.artifact);
  await assertUnreachable(origins.metrics);
  await compose(["rm", "--force", "server"], { echo: true });
  await startServer();
  const freshContainer = await serverContainerId();
  assert(
    freshContainer !== originalContainer,
    "Compose reused the stopped container",
  );
  await waitForHealthy(freshContainer);
  const restartedOrigins = await publishedOrigins();
  Object.assign(origins, restartedOrigins);

  const shown = await request(
    `${origins.management}/api/sites/${journey.siteId}`,
  );
  assert(shown.status === 200, `Restarted show returned ${shown.status}`);
  assert(
    deepEqual(stableSite(JSON.parse(shown.text)), journey.stableShow),
    "Restarted site/history differs from pre-stop state",
  );
  const artifact = await request(`${origins.artifact}${journey.artifactPath}`);
  assert(
    artifact.status === 200 && sha256(artifact.bytes) === journey.artifactHash,
    "Restarted artifact hash differs",
  );
}

async function caddyJourney(origins, journey) {
  await runDocker(["pull", CADDY_IMAGE], {
    echo: true,
    capture: false,
  });
  const password = `pw-${randomBytes(8).toString("hex")}`;
  const hashContainer = ownedResourceName(runId, "caddy-hash");
  state.extraContainers.push(hashContainer);
  await persistState();
  const passwordHash = (
    await runDocker([
      "run",
      "--rm",
      "--name",
      hashContainer,
      "--label",
      ownershipLabel(runId),
      CADDY_IMAGE,
      "caddy",
      "hash-password",
      "--plaintext",
      password,
    ])
  ).stdout.trim();
  state.extraContainers = state.extraContainers.filter(
    (value) => value !== hashContainer,
  );
  await persistState();
  assert(passwordHash.startsWith("$2"), "Caddy did not produce a bcrypt hash");
  const name = ownedResourceName(runId, "caddy");
  state.extraContainers.push(name);
  await persistState();
  await runDocker(
    [
      "run",
      "--detach",
      "--name",
      name,
      "--label",
      ownershipLabel(runId),
      "--network",
      `${project}_default`,
      "--publish",
      "127.0.0.1::8080",
      "--env",
      "OPENPAGE_MANAGEMENT_HOSTNAME=publisher.example.test",
      "--env",
      "OPENPAGE_ARTIFACT_HOSTNAME=pages.example.test",
      "--env",
      "OPENPAGE_MANAGEMENT_USER=smoke",
      "--env",
      `OPENPAGE_MANAGEMENT_PASSWORD_HASH=${passwordHash}`,
      "--volume",
      `${path.join(workspace, "deploy/Caddyfile.example")}:/etc/caddy/Caddyfile:ro`,
      CADDY_IMAGE,
      "caddy",
      "run",
      "--config",
      "/etc/caddy/Caddyfile",
    ],
    { echo: true },
  );
  const caddyOrigin = await containerPublishedOrigin(name, "8080/tcp");
  await waitForHttp(caddyOrigin, "missing.example.test", 404);
  const unauthorized = await requestWithHost(
    `${caddyOrigin}/health`,
    "publisher.example.test",
  );
  assert(
    unauthorized.status === 401,
    `Caddy unauthenticated Management returned ${unauthorized.status}`,
  );
  const authorized = await requestWithHost(
    `${caddyOrigin}/health`,
    "publisher.example.test",
    {
      authorization: `Basic ${Buffer.from(`smoke:${password}`).toString("base64")}`,
    },
  );
  assert(
    authorized.status === 200,
    `Caddy authenticated Management returned ${authorized.status}`,
  );
  const artifact = await requestWithHost(
    `${caddyOrigin}${journey.artifactPath}`,
    "pages.example.test",
  );
  assert(
    artifact.status === 200 && sha256(artifact.bytes) === journey.artifactHash,
    "Caddy Artifact routing changed bytes",
  );
  const metrics = await requestWithHost(
    `${caddyOrigin}/metrics`,
    "metrics.example.test",
  );
  assert(
    metrics.status === 404 &&
      !metrics.text.includes("# HELP") &&
      !metrics.text.includes("page_"),
    "Caddy exposed Metrics",
  );
  const inspect = await inspectContainer(name);
  assert(
    Object.values(inspect.NetworkSettings.Ports ?? {}).filter(
      (bindings) => Array.isArray(bindings) && bindings.length > 0,
    ).length === 1,
    "Caddy publishes more than its HTTP port",
  );
}

async function invalidStartupJourney() {
  const sameOriginMarker = `same-origin-${randomBytes(12).toString("hex")}`;
  await invalidContainerCase(
    "same-origin",
    {
      MANAGEMENT_PUBLIC_URL: `http://${sameOriginMarker}.example.test`,
      ARTIFACT_PUBLIC_BASE_URL: `http://${sameOriginMarker}.example.test`,
    },
    [sameOriginMarker],
    "CONFIG_PUBLIC_HOST_CONFLICT",
  );
  const metricsMarker = `metrics-host-${randomBytes(12).toString("hex")}`;
  await invalidContainerCase(
    "metrics-host",
    {
      METRICS_HOST: `/opt/openpage-private/${metricsMarker}`,
    },
    [metricsMarker, `/opt/openpage-private/${metricsMarker}`],
    "CONFIG_METRICS_HOST_INVALID",
  );
}

async function invalidContainerCase(
  caseName,
  overrides,
  sensitiveMarkers,
  expectedDiagnostic,
) {
  const name = ownedResourceName(runId, caseName);
  const volume = ownedResourceName(runId, `${caseName}-data`);
  state.extraContainers.push(name);
  state.extraVolumes.push(volume);
  await persistState();
  await runDocker([
    "volume",
    "create",
    "--label",
    ownershipLabel(runId),
    volume,
  ]);
  const environment = {
    NODE_ENV: "production",
    APP_DATA_DIR: "/data",
    MANAGEMENT_HOST: "0.0.0.0",
    MANAGEMENT_PORT: "3000",
    MANAGEMENT_PUBLIC_URL: "http://publisher.invalid.test",
    ARTIFACT_HOST: "0.0.0.0",
    ARTIFACT_PORT: "3001",
    ARTIFACT_PUBLIC_BASE_URL: "http://pages.invalid.test",
    METRICS_ENABLED: "true",
    METRICS_HOST: "0.0.0.0",
    METRICS_PORT: "9464",
    ...overrides,
  };
  const args = [
    "run",
    "--detach",
    "--name",
    name,
    "--label",
    ownershipLabel(runId),
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777",
    "--volume",
    `${volume}:/data`,
    "--publish",
    "127.0.0.1::3000",
    "--publish",
    "127.0.0.1::3001",
    "--publish",
    "127.0.0.1::9464",
  ];
  for (const [key, value] of Object.entries(environment))
    args.push("--env", `${key}=${value}`);
  args.push(image);
  await runDocker(args);
  const wait = await runDocker(["wait", name]);
  const exitCode = Number(wait.stdout.trim());
  assert(
    Number.isInteger(exitCode) && exitCode !== 0,
    `${caseName} invalid config exited successfully`,
  );
  const inspect = await inspectContainer(name);
  assert(
    inspect.Config.Env.includes("APP_DATA_DIR=/data"),
    `${caseName} did not keep APP_DATA_DIR on the writable volume`,
  );
  assert(
    inspect.Mounts.some(
      (mount) => mount.Destination === "/data" && mount.RW === true,
    ),
    `${caseName} did not mount writable /data`,
  );
  for (const origin of stoppedContainerLoopbackOrigins(inspect))
    await assertUnreachable(origin);
  const logResult = await runDocker(["logs", name]);
  const logs = `${logResult.stdout}\n${logResult.stderr}`
    .trim()
    .split("\n")
    .filter(Boolean);
  const records = logs.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`${caseName} emitted a non-JSON application log line`);
    }
  });
  assertSanitizedFatalRecords(records, [
    ...sensitiveMarkers,
    temporaryRoot,
    workspace,
  ]);
  const fatal = records.find((record) => record.level === "fatal");
  assert(
    fatal?.component === "application" &&
      fatal.event === "application.start.failed" &&
      fatal.diagnostic === expectedDiagnostic &&
      fatal.operation === "startApplication" &&
      fatal.outcome === "failed" &&
      fatal.errorCode === "INTERNAL_ERROR",
    `${caseName} fatal record did not identify ${expectedDiagnostic}`,
  );
  await runDocker(["rm", "--force", name]);
  await runDocker(["volume", "rm", volume]);
  const containerResidue = await runDocker(["inspect", name], {
    allowFailure: true,
  });
  const volumeResidue = await runDocker(["volume", "inspect", volume], {
    allowFailure: true,
  });
  assert(
    containerResidue.code !== 0 && volumeResidue.code !== 0,
    `${caseName} left Docker resources behind`,
  );
  state.extraContainers = state.extraContainers.filter(
    (value) => value !== name,
  );
  state.extraVolumes = state.extraVolumes.filter((value) => value !== volume);
  await persistState();
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(10_000),
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    status: response.status,
    bytes,
    text: Buffer.from(bytes).toString("utf8"),
  };
}

async function requestWithHost(url, host, headers = {}) {
  return await new Promise((resolve, reject) => {
    const request = httpRequest(
      url,
      {
        headers: { ...headers, host },
        signal: AbortSignal.timeout(10_000),
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const bytes = Buffer.concat(chunks);
          resolve({
            status: response.statusCode,
            bytes,
            text: bytes.toString("utf8"),
          });
        });
      },
    );
    request.on("error", reject);
    request.end();
  });
}

async function assertUnreachable(origin) {
  try {
    await request(`${origin}/health`);
  } catch {
    return;
  }
  throw new Error(`${origin} remained reachable after its container stopped`);
}

async function waitForHttp(origin, host, expectedStatus) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const response = await request(origin, { headers: { host } });
      if (response.status === expectedStatus) return;
    } catch {}
    await delay(250);
  }
  throw new Error(`HTTP listener ${origin} did not become ready`);
}

async function composePort(containerPort) {
  const result = await compose(["port", "server", String(containerPort)]);
  const match = /:(\d+)\s*$/u.exec(result.stdout.trim());
  if (match?.[1] === undefined)
    throw new Error(`Could not parse Compose port ${containerPort}`);
  return `http://127.0.0.1:${match[1]}`;
}

async function containerPublishedOrigin(container, port) {
  const inspect = await inspectContainer(container);
  const binding = inspect.NetworkSettings.Ports?.[port]?.[0];
  if (binding?.HostPort === undefined)
    throw new Error(`${container} does not publish ${port}`);
  return `http://127.0.0.1:${binding.HostPort}`;
}

async function inspectContainer(container) {
  const result = await runDocker(["inspect", container]);
  const values = JSON.parse(result.stdout);
  assert(
    Array.isArray(values) && values.length === 1,
    `Could not inspect ${container}`,
  );
  return values[0];
}

async function compose(args, options = {}) {
  return await runDocker(
    [
      "compose",
      "--file",
      "compose.yaml",
      "--file",
      "scripts/docker/compose.smoke.yaml",
      "--project-name",
      project,
      ...args,
    ],
    {
      cwd: workspace,
      env: { ...process.env, ...composeEnv },
      ...options,
    },
  );
}

async function persistState() {
  assertSmokeState(state, { workspace });
  const pending = `${stateFile}.pending-${process.pid}`;
  await writeFile(pending, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  await rename(pending, stateFile);
}

async function printDiagnostics() {
  await compose(["ps", "--all"], { allowFailure: true, echo: true });
  const container = await compose(["ps", "--quiet", "server"], {
    allowFailure: true,
  });
  if (container.stdout.trim() !== "") {
    const inspected = await inspectContainer(container.stdout.trim());
    process.stderr.write(
      `${JSON.stringify({
        id: inspected.Id,
        name: inspected.Name,
        state: inspected.State,
        runtime: {
          image: inspected.Config.Image,
          user: inspected.Config.User,
          command: inspected.Config.Cmd,
          readOnlyRoot: inspected.HostConfig.ReadonlyRootfs,
        },
        mounts: inspected.Mounts.map((mount) => ({
          type: mount.Type,
          destination: mount.Destination,
          writable: mount.RW,
        })),
      })}\n`,
    );
    const logs = await runDocker(
      ["logs", "--tail", "200", container.stdout.trim()],
      { allowFailure: true },
    );
    process.stderr.write(logs.stdout);
    process.stderr.write(logs.stderr);
  }
}

async function cleanup() {
  await run(
    process.execPath,
    [fileURLToPath(new URL("cleanup.mjs", import.meta.url))],
    {
      env: { ...process.env, OPENPAGE_DOCKER_SMOKE_STATE: stateFile },
      allowFailure: false,
      echo: true,
    },
  );
}

function stableSite(site) {
  return {
    id: site.id,
    name: site.name,
    slug: site.slug,
    artifactUrl: site.artifactUrl,
    activeDeploymentId: site.activeDeploymentId,
    deployments: site.deployments,
    retention: site.retention,
  };
}

function expectedHtmlDeployment(id, versionNumber, totalBytes, isActive) {
  return {
    id,
    versionNumber,
    label:
      versionNumber === 1
        ? "Initial deployment"
        : `Deployment ${versionNumber}`,
    sourceKind: "html",
    sourceFilename: "index.html",
    fileCount: 1,
    totalBytes,
    isActive,
  };
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function deepEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
