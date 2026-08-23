import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  VERSION_MANIFESTS,
  assertStableTag,
  assertStableVersion,
  compareStableVersions,
  selectPreviousStableRelease,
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

test("canonical stable version helpers compare and select only lower releases", () => {
  assert.equal(assertStableTag("v1.2.3"), "v1.2.3");
  assert.throws(() => assertStableTag("v01.2.3"), /stable X\.Y\.Z/u);
  assert.equal(compareStableVersions("1.10.0", "1.9.9"), 1);
  assert.equal(
    compareStableVersions("9007199254740993.0.0", "9007199254740992.0.0"),
    1,
  );
  assert.equal(
    selectPreviousStableRelease(
      [
        [
          { tag_name: "v1.9.9", draft: false, prerelease: false },
          { tag_name: "v01.2.3", draft: false, prerelease: false },
          { tag_name: "v1.10.0", draft: false, prerelease: true },
        ],
        [{ tag_name: "v2.0.0", draft: false, prerelease: false }],
      ],
      "v1.10.0",
    ),
    "v1.9.9",
  );
});

test("seven canonical manifests and release tag must agree exactly", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "openpage-version-test-"));
  try {
    for (const manifest of VERSION_MANIFESTS) {
      await mkdir(path.dirname(path.join(root, manifest)), { recursive: true });
      await writeFile(
        path.join(root, manifest),
        '{"version":"1.2.3","license":"Apache-2.0"}\n',
      );
    }
    assert.equal(
      (await verifyVersions({ workspaceDirectory: root, tag: "v1.2.3" }))
        .version,
      "1.2.3",
    );
    const mismatch = path.join(root, VERSION_MANIFESTS.at(-1));
    await writeFile(mismatch, '{"version":"1.2.4","license":"Apache-2.0"}\n');
    await assert.rejects(
      verifyVersions({ workspaceDirectory: root }),
      /versions differ/u,
    );
    await writeFile(mismatch, '{"version":"1.2.3","license":"Apache-2.0"}\n');
    await assert.rejects(
      verifyVersions({ workspaceDirectory: root, tag: "1.2.3" }),
      /exactly v1\.2\.3/u,
    );
    await writeFile(mismatch, '{"version":"1.2.3","license":"MIT"}\n');
    await assert.rejects(
      verifyVersions({ workspaceDirectory: root }),
      /licenses must all be Apache-2\.0/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
