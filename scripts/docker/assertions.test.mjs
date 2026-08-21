import assert from "node:assert/strict";
import test from "node:test";

import {
  assertExactDeploymentHistory,
  assertSanitizedFatalRecords,
} from "./assertions.mjs";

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
