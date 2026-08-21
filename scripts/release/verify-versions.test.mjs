import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  VERSION_MANIFESTS,
  assertStableVersion,
  verifyVersions,
} from "./verify-versions.mjs";

test("stable version policy rejects ambiguous version syntax", () => {
  for (const invalid of [
    "v1.2.3",
    "01.2.3",
    "1.02.3",
    "1.2.03",
    "1.2.3-beta",
    "1.2.3+build",
    " 1.2.3",
    "1.2.3 ",
    "^1.2.3",
  ]) {
    assert.throws(() => assertStableVersion(invalid), /stable X\.Y\.Z/u);
  }
  assert.equal(assertStableVersion("0.1.0"), "0.1.0");
});

test("seven canonical manifests and release tag must agree exactly", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "openpage-version-test-"));
  try {
    for (const manifest of VERSION_MANIFESTS) {
      await mkdir(path.dirname(path.join(root, manifest)), { recursive: true });
      await writeFile(path.join(root, manifest), '{"version":"1.2.3"}\n');
    }
    assert.equal(
      (await verifyVersions({ workspaceDirectory: root, tag: "v1.2.3" }))
        .version,
      "1.2.3",
    );
    const mismatch = path.join(root, VERSION_MANIFESTS.at(-1));
    await writeFile(mismatch, '{"version":"1.2.4"}\n');
    await assert.rejects(
      verifyVersions({ workspaceDirectory: root }),
      /versions differ/u,
    );
    await writeFile(mismatch, '{"version":"1.2.3"}\n');
    await assert.rejects(
      verifyVersions({ workspaceDirectory: root, tag: "1.2.3" }),
      /exactly v1\.2\.3/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
