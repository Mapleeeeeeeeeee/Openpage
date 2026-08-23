import path from "node:path";
import { LICENSE_SHA256 } from "../release/distribution-contract.mjs";

const DEPLOYMENT_FIELDS = [
  "createdAt",
  "fileCount",
  "id",
  "isActive",
  "label",
  "sourceFilename",
  "sourceKind",
  "totalBytes",
  "versionNumber",
];
const CANONICAL_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const EMBEDDED_ABSOLUTE_PATH =
  /(?:file:\/\/\/|(?:^|[\s"'(])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+)/u;
const SERVER_PORTS = ["3000/tcp", "3001/tcp", "9464/tcp"];
export function assertRuntimeLicenseDigest(digest) {
  assert(
    digest === LICENSE_SHA256,
    "Runtime image is missing the unmodified Apache License 2.0 text",
  );
}

export function assertExactDeploymentHistory(site, expected) {
  assert(
    site.activeDeploymentId === expected[0]?.id,
    "Active deployment ID does not match the newest expected deployment",
  );
  assert(
    Array.isArray(site.deployments) &&
      site.deployments.length === expected.length,
    `Deployment history length is not ${expected.length}`,
  );
  for (let index = 0; index < expected.length; index += 1) {
    const actual = site.deployments[index];
    const wanted = expected[index];
    assert(
      Object.keys(actual).sort().join(",") === DEPLOYMENT_FIELDS.join(","),
      `Deployment ${index} fields differ from the public contract`,
    );
    for (const field of [
      "id",
      "versionNumber",
      "label",
      "sourceKind",
      "sourceFilename",
      "fileCount",
      "totalBytes",
      "isActive",
    ]) {
      assert(
        actual[field] === wanted[field],
        `Deployment ${index} ${field} is ${JSON.stringify(actual[field])}, expected ${JSON.stringify(wanted[field])}`,
      );
    }
    assert(
      typeof actual.createdAt === "string" &&
        CANONICAL_UTC.test(actual.createdAt) &&
        Number.isFinite(Date.parse(actual.createdAt)),
      `Deployment ${index} createdAt is not canonical UTC`,
    );
  }
}

export function assertSanitizedFatalRecords(records, sensitiveMarkers) {
  const fatals = records.filter((record) => record.level === "fatal");
  assert(
    fatals.length === 1,
    `Expected one fatal record, received ${fatals.length}`,
  );
  const fatal = fatals[0];
  const serialized = JSON.stringify(fatal);
  for (const marker of sensitiveMarkers) {
    assert(
      !serialized.includes(marker),
      "Fatal record leaked an injected marker",
    );
  }
  assert(
    !EMBEDDED_ABSOLUTE_PATH.test(serialized),
    "Fatal record leaked an absolute filesystem path",
  );
  for (const frame of collectFrames(fatal.error)) {
    assert(typeof frame.file === "string", "Fatal stack frame has no file");
    assert(
      !path.posix.isAbsolute(frame.file) &&
        !path.win32.isAbsolute(frame.file) &&
        !frame.file.startsWith("file://"),
      `Fatal stack frame leaked an absolute file: ${frame.file}`,
    );
    assert(
      frame.file.startsWith("$APP_ROOT/") ||
        frame.file.startsWith("node:") ||
        (!frame.file.startsWith("$") && !frame.file.includes(":")),
      `Fatal stack frame uses an undocumented path form: ${frame.file}`,
    );
  }
}

export function stoppedContainerLoopbackOrigins(inspect) {
  assert(
    inspect?.State?.Running === false,
    "Invalid container must be stopped before listener checks",
  );
  const configured = inspect?.HostConfig?.PortBindings;
  assert(
    typeof configured === "object" && configured !== null,
    "Invalid container has no configured port bindings",
  );
  assert(
    Object.keys(configured).sort().join(",") ===
      [...SERVER_PORTS].sort().join(","),
    "Invalid container configured ports differ from the three server planes",
  );
  for (const port of SERVER_PORTS) {
    const bindings = configured[port];
    assert(
      Array.isArray(bindings) &&
        bindings.length === 1 &&
        bindings[0]?.HostIp === "127.0.0.1" &&
        typeof bindings[0]?.HostPort === "string",
      `Invalid container did not configure ${port} exclusively on host loopback`,
    );
  }

  const runtime = inspect?.NetworkSettings?.Ports;
  if (runtime === undefined || runtime === null) return [];
  assert(
    typeof runtime === "object" &&
      Object.keys(runtime).every((port) => SERVER_PORTS.includes(port)),
    "Invalid container runtime exposed an unexpected port",
  );
  const origins = [];
  for (const port of SERVER_PORTS) {
    const bindings = runtime[port];
    if (bindings === undefined || bindings === null) continue;
    assert(
      Array.isArray(bindings) && bindings.length === 1,
      `Invalid container retained ambiguous runtime bindings for ${port}`,
    );
    const binding = bindings[0];
    const hostPort = Number(binding?.HostPort);
    assert(
      binding?.HostIp === "127.0.0.1" &&
        Number.isInteger(hostPort) &&
        hostPort >= 1 &&
        hostPort <= 65_535,
      `Invalid container retained a non-loopback runtime binding for ${port}`,
    );
    origins.push(`http://127.0.0.1:${hostPort}`);
  }
  return origins;
}

function collectFrames(error) {
  if (typeof error !== "object" || error === null) return [];
  return [
    ...(Array.isArray(error.frames) ? error.frames : []),
    ...collectFrames(error.cause),
    ...(Array.isArray(error.aggregate)
      ? error.aggregate.flatMap((child) => collectFrames(child))
      : []),
  ];
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
