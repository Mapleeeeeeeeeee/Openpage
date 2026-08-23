import assert from "node:assert/strict";
import test from "node:test";

import {
  assertExactDeploymentHistory,
  assertSanitizedFatalRecords,
  assertRuntimeLicenseDigest,
  stoppedContainerLoopbackOrigins,
} from "./assertions.mjs";

test("runtime image license gate rejects a missing or modified license", () => {
  assert.doesNotThrow(() =>
    assertRuntimeLicenseDigest(
      "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
    ),
  );
  for (const digest of [undefined, "0".repeat(64)])
    assert.throws(() => assertRuntimeLicenseDigest(digest), /Apache License/u);
});

const VERSION_ONE_ID = "11111111-1111-4111-8111-111111111111";
const VERSION_TWO_ID = "22222222-2222-4222-8222-222222222222";

test("deployment history requires exact version, default label, artifact metadata, and active state", () => {
  const versions = expectedVersions();
  assert.doesNotThrow(() =>
    assertExactDeploymentHistory(siteWith(versions), versions),
  );
  for (const mutation of [
    { field: "versionNumber", value: 3 },
    { field: "label", value: "unexpected" },
    { field: "totalBytes", value: 999 },
    { field: "isActive", value: false },
  ]) {
    const changed = structuredClone(versions);
    changed[0][mutation.field] = mutation.value;
    assert.throws(
      () => assertExactDeploymentHistory(siteWith(changed), versions),
      new RegExp(mutation.field, "u"),
    );
  }
});

test("deployment history rejects missing fields, reordered versions, and noncanonical timestamps", () => {
  const versions = expectedVersions();
  const missingField = siteWith(versions);
  delete missingField.deployments[0].label;
  assert.throws(() => assertExactDeploymentHistory(missingField, versions));

  const reordered = siteWith([...versions].reverse());
  assert.throws(() => assertExactDeploymentHistory(reordered, versions));

  const invalidTime = siteWith(versions);
  invalidTime.deployments[0].createdAt = "2026-08-21T12:00:00Z";
  assert.throws(() => assertExactDeploymentHistory(invalidTime, versions));
});

test("fatal privacy accepts documented sanitized frames", () => {
  assert.doesNotThrow(() =>
    assertSanitizedFatalRecords(
      [
        fatalRecord([
          "$APP_ROOT/apps/server/dist/main.js",
          "node:internal/main",
          "zod/index.js",
        ]),
      ],
      ["secret-marker"],
    ),
  );
});

test("fatal privacy rejects injected markers and Unix, file URL, or Windows absolute frames", () => {
  for (const record of [
    { ...fatalRecord([]), diagnostic: "secret-marker" },
    fatalRecord(["/opt/openpage/private/main.js"]),
    fatalRecord(["file:///var/lib/openpage/main.js"]),
    fatalRecord(["C:\\openpage\\private\\main.js"]),
  ]) {
    assert.throws(() =>
      assertSanitizedFatalRecords([record], ["secret-marker"]),
    );
  }
});

test("stopped invalid containers retain the configured loopback boundary after runtime mappings are released", () => {
  const inspect = stoppedContainerInspect();
  assert.deepEqual(stoppedContainerLoopbackOrigins(inspect), []);

  inspect.NetworkSettings.Ports = {
    "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: "41000" }],
    "3001/tcp": null,
    "9464/tcp": [{ HostIp: "127.0.0.1", HostPort: "41001" }],
  };
  assert.deepEqual(stoppedContainerLoopbackOrigins(inspect), [
    "http://127.0.0.1:41000",
    "http://127.0.0.1:41001",
  ]);
});

test("stopped container network oracle rejects boundary and lifecycle mutations", () => {
  const mutations = [
    (inspect) => (inspect.State.Running = true),
    (inspect) => delete inspect.HostConfig.PortBindings["3000/tcp"],
    (inspect) =>
      (inspect.HostConfig.PortBindings["3000/tcp"][0].HostIp = "0.0.0.0"),
    (inspect) =>
      (inspect.HostConfig.PortBindings["3000/tcp"][0].HostPort = null),
    (inspect) =>
      (inspect.HostConfig.PortBindings["8080/tcp"] = [
        { HostIp: "127.0.0.1", HostPort: "" },
      ]),
    (inspect) =>
      (inspect.NetworkSettings.Ports = {
        "3000/tcp": [{ HostIp: "0.0.0.0", HostPort: "41000" }],
        "3001/tcp": null,
        "9464/tcp": null,
      }),
  ];
  for (const mutate of mutations) {
    const inspect = stoppedContainerInspect();
    mutate(inspect);
    assert.throws(() => stoppedContainerLoopbackOrigins(inspect));
  }
});

function expectedVersions() {
  return [
    expectedVersion(VERSION_TWO_ID, 2, 48, true),
    expectedVersion(VERSION_ONE_ID, 1, 42, false),
  ];
}

function expectedVersion(id, versionNumber, totalBytes, isActive) {
  return {
    id,
    versionNumber,
    label: null,
    sourceKind: "html",
    sourceFilename: "index.html",
    fileCount: 1,
    totalBytes,
    isActive,
  };
}

function siteWith(expected) {
  return {
    activeDeploymentId: expected[0].id,
    deployments: expected.map((deployment, index) => ({
      ...deployment,
      createdAt: `2026-08-21T12:00:0${index}.000Z`,
    })),
  };
}

function fatalRecord(files) {
  return {
    level: "fatal",
    error: {
      frames: files.map((file) => ({ file, line: 1, column: 1 })),
      cause: null,
      aggregate: [],
    },
  };
}

function stoppedContainerInspect() {
  return {
    State: { Running: false },
    HostConfig: {
      PortBindings: Object.fromEntries(
        ["3000/tcp", "3001/tcp", "9464/tcp"].map((port) => [
          port,
          [{ HostIp: "127.0.0.1", HostPort: "" }],
        ]),
      ),
    },
    NetworkSettings: { Ports: {} },
  };
}
