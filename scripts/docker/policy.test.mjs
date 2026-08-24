import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { DOCKER_SMOKE_OWNERSHIP_LABEL } from "./smoke-state.mjs";
import { assertLocalOnlyDockerCommand, run } from "./command.mjs";

const workspace = fileURLToPath(new URL("../../", import.meta.url));

function assertDockerCiNodeMatrixPolicy(source) {
  const dockerJob = source.slice(source.indexOf("  docker:\n"));
  assert.match(
    dockerJob,
    /strategy:\n\s+fail-fast: false\n\s+matrix:\n\s+node-version: \[24, 26\]/u,
  );
  assert.match(dockerJob, /node-version: \$\{\{ matrix\.node-version \}\}/u);
  assert.match(
    dockerJob,
    /node scripts\/docker\/platforms\.mjs --node-version "\$\{\{ matrix\.node-version \}\}"/u,
  );
  assert.match(
    dockerJob,
    /node scripts\/docker\/smoke\.mjs --node-version "\$\{\{ matrix\.node-version \}\}"/u,
  );
  assert.doesNotMatch(dockerJob, /Pin Docker builds|OPENPAGE_REAL_DOCKER|GITHUB_PATH/u);
}

function assertDockerfileToolchainPolicy(source) {
  assert.doesNotMatch(source, /pnpm@\d/u);
  assert.match(source, /^ARG NODE_VERSION=24$/mu);
  assert.match(
    source,
    /^COPY package\.json scripts\/activate-pnpm\.sh \.\/$/mu,
  );
  assert.equal(matches(source, /sh \.\/activate-pnpm\.sh package\.json/gu), 1);
  const manifestCopy = source.indexOf(
    "COPY package.json scripts/activate-pnpm.sh ./",
  );
  const activation = source.indexOf("sh ./activate-pnpm.sh package.json");
  const install = source.indexOf("pnpm install --frozen-lockfile");
  const runtimeLoad = source.indexOf("node --input-type=module -e");
  assert.ok(
    manifestCopy >= 0 &&
      activation > manifestCopy &&
      install > activation &&
      runtimeLoad > install,
    "Docker must derive pnpm before install and keep the native runtime load smoke",
  );
}

test("Dockerfile keeps builder and runtime on one Node major with a native runtime load smoke", async () => {
  const source = await sourceFile("Dockerfile");
  assertDockerfileToolchainPolicy(source);
  assert.equal(
    matches(
      source,
      /^FROM node:\$\{NODE_VERSION\}-bookworm-slim AS (?:builder|runtime)$/gmu,
    ),
    2,
  );
  assert.match(source, /pnpm install --frozen-lockfile/u);
  assert.doesNotMatch(source, /pnpm --filter .* rebuild better-sqlite3/u);
  assert.match(source, /node --input-type=module -e[\s\S]*better-sqlite3/u);
  assert.match(source, /deploy --prod \/runtime\/apps\/server/u);
  assert.match(source, /^COPY LICENSE \/runtime\/LICENSE$/mu);
  assert.match(source, /^USER node$/mu);
  assert.match(source, /^VOLUME \["\/data"\]$/mu);
  assert.match(source, /^CMD \["node", "apps\/server\/dist\/main\.js"\]$/mu);
  assert.doesNotMatch(source, /^COPY \. /mu);
  assert.doesNotMatch(source, /(?:npm|pnpm) (?:run )?dev/u);
  for (const metadata of [
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "node_modules/.modules.yaml",
    "node_modules/.package-map.json",
    "node_modules/.pnpm/lock.yaml",
    "node_modules/.pnpm-workspace-state-v1.json",
  ]) {
    assert.match(source, new RegExp(escapePattern(metadata), "u"));
  }
  assert.match(source, /find \/runtime\/apps\/server\/dist -type f/u);
  assert.match(source, /-name '\*\.d\.ts'/u);
  assert.match(source, /-name '\*\.js\.map'/u);
  assert.match(source, /-name __tests__/u);
  assert.doesNotMatch(source, /-name (?:src|LICENSE|LICENCE)/u);
});

test("Docker policy rejects hardcoded pnpm versions and activation after install", async () => {
  const source = await sourceFile("Dockerfile");
  assert.throws(() =>
    assertDockerfileToolchainPolicy(
      source.replace(
        "sh ./activate-pnpm.sh package.json",
        "corepack prepare pnpm@11.19.0 --activate",
      ),
    ),
  );
  assert.throws(() =>
    assertDockerfileToolchainPolicy(
      source
        .replace("    && sh ./activate-pnpm.sh package.json\n", "")
        .replace(
          "RUN pnpm install --frozen-lockfile",
          "RUN pnpm install --frozen-lockfile\nRUN sh ./activate-pnpm.sh package.json",
        ),
    ),
  );
});

test("Server package limits production deploy files to dist", async () => {
  const manifest = JSON.parse(await sourceFile("apps/server/package.json"));
  assert.deepEqual(manifest.files, ["dist"]);
});

test("Docker build context excludes local outputs, credentials, and persistent data", async () => {
  const source = await sourceFile(".dockerignore");
  for (const excluded of [
    ".git",
    ".env",
    "node_modules",
    "dist",
    "coverage",
    "data",
    "performance-results",
    "release-assets",
  ]) {
    assert.match(source, new RegExp(`^${escapePattern(excluded)}$`, "mu"));
  }
  assert.match(source, /^!\.env\.docker\.example$/mu);
});

test("Compose binds three planes to loopback and hardens the container", async () => {
  const source = await sourceFile("compose.yaml");
  const smokeOverride = await sourceFile("scripts/docker/compose.smoke.yaml");
  assert.equal(
    matches(
      source,
      /^\s+host_ip: \$\{OPENPAGE_[A-Z_]+_BIND:-127\.0\.0\.1\}$/gmu,
    ),
    3,
  );
  for (const target of [3000, 3001, 9464])
    assert.match(source, new RegExp(`target: ${target}\\b`, "u"));
  assert.match(source, /^\s+read_only: true$/mu);
  assert.match(source, /^\s+init: true$/mu);
  assert.match(source, /^\s+stop_grace_period: 30s$/mu);
  assert.match(source, /^\s+- ALL$/mu);
  assert.match(source, /no-new-privileges:true/u);
  assert.match(source, /\/tmp:rw,noexec,nosuid,nodev/u);
  assert.match(source, /openpage-data:\/data/u);
  assert.doesNotMatch(
    source,
    /^\s+healthcheck:/mu,
    "Compose must inherit the image-native Dockerfile healthcheck",
  );
  assert.doesNotMatch(smokeOverride, /^\s+healthcheck:/mu);
  assert.doesNotMatch(source, /OPENPAGE_RUN_ID|docker-smoke/u);
  assert.equal(
    matches(
      smokeOverride,
      new RegExp(
        `^\\s+${escapePattern(DOCKER_SMOKE_OWNERSHIP_LABEL)}: ${escapePattern("${OPENPAGE_RUN_ID:?OPENPAGE_RUN_ID is required}")}$`,
        "gmu",
      ),
    ),
    3,
  );
  assert.doesNotMatch(source, /privileged:\s*true/u);
  assert.doesNotMatch(source, /network_mode:\s*host/u);
});

test("Caddy protects Management and never routes Metrics", async () => {
  const source = await sourceFile("deploy/Caddyfile.example");
  assert.match(source, /@management host \{\$OPENPAGE_MANAGEMENT_HOSTNAME\}/u);
  assert.match(source, /basic_auth/u);
  assert.match(source, /reverse_proxy server:3000/u);
  assert.match(source, /@artifact host \{\$OPENPAGE_ARTIFACT_HOSTNAME\}/u);
  assert.match(source, /reverse_proxy server:3001/u);
  assert.match(source, /respond "Not Found" 404/u);
  assert.doesNotMatch(source, /(?:9464|reverse_proxy\s+[^\n]*metrics)/u);
});

test("README makes Docker Compose the supported Server entry point with hostname and Management warnings", async () => {
  const source = await sourceFile("README.md");
  assert.match(source, /^## 用 Docker Compose 部署 Server$/mu);
  assert.match(
    source,
    /docker compose --env-file \.env\.docker up --build --detach --wait/u,
  );
  assert.match(source, /Management 與 Artifact 必須使用不同 hostname/u);
  assert.match(source, /Management API 沒有內建登入機制/u);
  assert.match(
    source,
    /\[Server Docker 部署手冊\]\(docs\/operations\/server-docker-deployment\.md\)/u,
  );
  assert.doesNotMatch(source, /Server 的 Docker image 與部署流程目前未包含/u);
});

test("Docker CI is read-only, bounded, pinned, and has an always cleanup", async () => {
  const source = await sourceFile(".github/workflows/ci.yml");
  const dockerJob = source.slice(source.indexOf("  docker:\n"));
  assertDockerCiNodeMatrixPolicy(source);
  assert.match(source, /^permissions:\n  contents: read$/mu);
  assert.match(dockerJob, /timeout-minutes: 25/u);
  assert.match(dockerJob, /docker\/setup-qemu-action@[a-f0-9]{40}/u);
  assert.match(dockerJob, /docker\/setup-buildx-action@[a-f0-9]{40}/u);
  assert.match(dockerJob, /node --test scripts\/docker\/\*\.test\.mjs/u);
  assert.match(dockerJob, /node scripts\/docker\/platforms\.mjs/u);
  assert.match(dockerJob, /node scripts\/docker\/smoke\.mjs/u);
  assert.match(dockerJob, /if: always\(\)/u);
  assert.match(dockerJob, /node scripts\/docker\/cleanup\.mjs/u);
  assert.doesNotMatch(
    dockerJob,
    /docker\s+login|--push|ghcr\.io|packages:\s*write/iu,
  );
  const packageJob = source.slice(
    source.indexOf("  package:\n"),
    source.indexOf("  docker:\n"),
  );
  assert.doesNotMatch(packageJob, /^\s+needs:/mu);
});

test("Docker CI policy rejects a matrix leg without its Node build argument", async () => {
  const source = await sourceFile(".github/workflows/ci.yml");
  const mutated = source.replace(
    / --node-version "\$\{\{ matrix\.node-version \}\}"/u,
    "",
  );
  assert.notEqual(mutated, source, "missing Docker build-arg fixture");
  assert.throws(() => assertDockerCiNodeMatrixPolicy(mutated));
});

test("Docker CI policy covers both matrix Dockerfile build paths", async () => {
  const workflow = await sourceFile(".github/workflows/ci.yml");
  const platforms = await sourceFile("scripts/docker/platforms.mjs");
  const smoke = await sourceFile("scripts/docker/smoke.mjs");
  const dockerJob = workflow.slice(workflow.indexOf("  docker:\n"));

  assert.match(
    platforms,
    /"buildx",\s*"build"[\s\S]{0,180}"--platform"[\s\S]{0,180}"--output"/u,
    "multi-arch validation must build the Dockerfile through Buildx",
  );
  assert.match(
    smoke,
    /"buildx",\s*"build"[\s\S]{0,180}"--load"[\s\S]{0,180}"--platform"/u,
    "native smoke must build and load the Dockerfile through Buildx",
  );
  assert.match(
    dockerJob,
    /platforms\.mjs --node-version "\$\{\{ matrix\.node-version \}\}"[\s\S]*smoke\.mjs --node-version "\$\{\{ matrix\.node-version \}\}"/u,
    "every Dockerfile build helper must receive the matrix Node version",
  );
  assert.match(platforms, /optionValue\("--node-version"\)/u);
  assert.match(platforms, /`NODE_VERSION=\$\{nodeVersion\}`/u);
  assert.match(smoke, /optionValue\("--node-version"\)/u);
  assert.match(smoke, /`NODE_VERSION=\$\{nodeVersion\}`/u);
});

test("Build and smoke scripts cannot publish container images", async () => {
  const platforms = await sourceFile("scripts/docker/platforms.mjs");
  const smoke = await sourceFile("scripts/docker/smoke.mjs");
  assert.match(platforms, /type=oci,dest=\$\{layout\},tar=false/u);
  assert.match(platforms, /createReadStream\(filename\)/u);
  assert.match(platforms, /await stat\(filename\)/u);
  assert.match(platforms, /jsonBlobs: new Map\(\)/u);
  assert.doesNotMatch(platforms, /readDescriptorBlob/u);
  assert.match(platforms, /linux\/amd64/u);
  assert.match(platforms, /linux\/arm64/u);
  assert.match(smoke, /"--load"/u);
  assert.match(smoke, /scripts\/docker\/compose\.smoke\.yaml/u);
  assert.match(platforms, /echo: true, capture: false/u);
  assert.match(smoke, /"pull", CADDY_IMAGE[\s\S]{0,120}capture: false/u);
  assert.match(smoke, /"buildx",[\s\S]{0,260}capture: false/u);
  assert.match(smoke, /Runtime image contains development-only paths/u);
  assert.match(smoke, /State\.ExitCode === 0/u);
  assert.match(smoke, /State\.OOMKilled === false/u);
  assert.match(smoke, /async function waitForHealthy\(container\)/u);
  assert.match(smoke, /State\.Health\?\.Status/u);
  assert.match(smoke, /await waitForHealthy\(container\)/u);
  assert.match(smoke, /caddy:2\.10\.2-alpine@sha256:[a-f0-9]{64}/u);
  assert.doesNotMatch(
    `${platforms}\n${smoke}`,
    /"--push"|docker\s+login|ghcr\.io/iu,
  );
});

test("every Docker invocation passes through the structural no-publish policy", async () => {
  for (const filename of ["platforms.mjs", "smoke.mjs", "cleanup.mjs"]) {
    const source = await sourceFile(`scripts/docker/${filename}`);
    assert.doesNotMatch(
      source,
      /\brun\(\s*["']docker["']/u,
      `${filename} bypasses the Docker command policy`,
    );
    assert.match(source, /\brunDocker\(/u);
  }
});

test("Docker orchestration has exactly one child-process command wrapper", async () => {
  const directory = path.join(workspace, "scripts/docker");
  const filenames = (await readdir(directory))
    .filter((filename) => filename.endsWith(".mjs"))
    .filter((filename) => !filename.endsWith(".test.mjs"));
  const sources = new Map(
    await Promise.all(
      filenames.map(async (filename) => [
        filename,
        await sourceFile(`scripts/docker/${filename}`),
      ]),
    ),
  );

  for (const [filename, source] of sources) {
    assertDockerCommandBoundary(filename, source);
  }
  assert.equal(
    [...sources.values()].filter((source) =>
      /from ["']node:child_process["']/u.test(source),
    ).length,
    1,
  );
});

test("Docker command boundary rejects spawn and execFile bypasses", async () => {
  const smoke = await sourceFile("scripts/docker/smoke.mjs");
  for (const mutation of [
    `import { spawn } from "node:child_process";\n${smoke}\nspawn("docker", ["push", "unsafe"]);`,
    `import { execFile } from "node:child_process";\n${smoke}\nexecFile("docker", ["push", "unsafe"]);`,
    `import { execa } from "execa";\n${smoke}\nexeca("docker", ["push", "unsafe"]);`,
    `${smoke}\nconst child = await import("node:child_process");\nchild.spawn("docker", ["push", "unsafe"]);`,
    `${smoke}\nconst child = require("node:child_process");\nchild.execFile("docker", ["push", "unsafe"]);`,
    `${smoke}\nprocess.getBuiltinModule("node:child_process").spawn("docker", []);`,
  ]) {
    assert.throws(() => assertDockerCommandBoundary("smoke.mjs", mutation));
  }
});

test("Docker command policy rejects every publishing command shape", () => {
  const mutations = [
    ["push", "openpage-server:test"],
    ["login", "registry.example.test"],
    ["imagetools", "create", "openpage-server:test"],
    ["buildx", "imagetools", "create", "openpage-server:test"],
    ["image", "push", "openpage-server:test"],
    ["manifest", "push", "openpage-server:test"],
    ["compose", "--file", "compose.yaml", "push"],
    ["buildx", "build", "--push", "."],
    ["buildx", "build", "--push=true", "."],
    ["buildx", "build", "--output", "type=registry,ref=example.test/openpage"],
    ["buildx", "build", "-o", "type=registry"],
    ["build", "--output=type=registry,ref=example.test/openpage", "."],
    ["build", "-o=type=registry", "."],
    ["buildx", "build", "--output", "type=image,push=true", "."],
  ];
  for (const args of mutations) {
    assert.throws(
      () => assertLocalOnlyDockerCommand(args),
      /Docker publishing command is forbidden/u,
      args.join(" "),
    );
  }
});

test("generic command execution cannot bypass the Docker publishing policy", async () => {
  await assert.rejects(
    run("docker", ["push", "openpage-server:test"]),
    /Docker publishing command is forbidden/u,
  );
});

test("Docker command policy accepts local build, load, pull, and cleanup commands", () => {
  for (const args of [
    ["version"],
    ["pull", "caddy:local"],
    ["buildx", "build", "--load", "--platform", "linux/amd64", "."],
    ["buildx", "build", "--output", "type=oci,dest=/tmp/layout", "."],
    ["compose", "--file", "compose.yaml", "down", "--volumes"],
    ["run", "--env", "EXAMPLE=--push", "openpage-server:test"],
  ]) {
    assert.doesNotThrow(
      () => assertLocalOnlyDockerCommand(args),
      args.join(" "),
    );
  }
});

async function sourceFile(relativePath) {
  return await readFile(path.join(workspace, relativePath), "utf8");
}

function assertDockerCommandBoundary(filename, source) {
  const launcherModule =
    /(?:from\s+["'](?:node:)?child_process["']|(?:import|require)\(\s*["'](?:node:)?child_process["']\s*\)|from\s+["'](?:execa|shelljs|zx)["'])/u;
  const launcherCall =
    /(?:\b(?:Bun\.spawn|Deno\.Command)|\.\s*(?:execFile|execFileSync|execSync|fork|spawn|spawnSync)|(?<![.\w])(?:exec|execFile|execFileSync|execSync|execa(?:Command)?|fork|spawn|spawnSync))\s*\(/u;
  const hiddenBuiltin =
    /\bprocess\.(?:binding|getBuiltinModule)\s*\([^)]*(?:child_process|spawn_sync)/u;

  if (filename === "command.mjs") {
    assert.equal(
      matches(source, /import \{ spawn \} from "node:child_process";/gu),
      1,
      "command.mjs must remain the unique process-launch wrapper",
    );
    assert.doesNotMatch(
      source.replace('import { spawn } from "node:child_process";', ""),
      launcherModule,
    );
    assert.doesNotMatch(source, hiddenBuiltin);
    return;
  }

  assert.doesNotMatch(
    source,
    launcherModule,
    `${filename} must not import a process launcher`,
  );
  assert.doesNotMatch(
    source,
    launcherCall,
    `${filename} must not invoke a process launcher`,
  );
  assert.doesNotMatch(
    source,
    hiddenBuiltin,
    `${filename} must not obtain a hidden process launcher`,
  );
}

function matches(value, pattern) {
  return [...value.matchAll(pattern)].length;
}

function escapePattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
