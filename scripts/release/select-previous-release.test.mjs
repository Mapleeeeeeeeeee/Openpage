import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { selectPreviousRelease } from "./select-previous-release.mjs";

test("previous release selection writes both audit artifact and workflow output", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "openpage-previous-"));
  try {
    const releasesFile = path.join(directory, "releases.json");
    const artifactFile = path.join(directory, "selection.json");
    const githubOutputFile = path.join(directory, "github-output");
    await writeFile(
      releasesFile,
      JSON.stringify([
        [
          { tag_name: "v1.2.9", draft: false, prerelease: false },
          { tag_name: "v01.2.3", draft: false, prerelease: false },
          { tag_name: "v1.10.0", draft: false, prerelease: false },
        ],
      ]),
    );
    await writeFile(githubOutputFile, "existing=value\n");
    const result = await selectPreviousRelease({
      releasesFile,
      currentTag: "v1.10.1",
      artifactFile,
      githubOutputFile,
    });
    assert.deepEqual(result, {
      schemaVersion: 1,
      currentTag: "v1.10.1",
      previousTag: "v1.10.0",
    });
    assert.deepEqual(JSON.parse(await readFile(artifactFile, "utf8")), result);
    assert.equal(
      await readFile(githubOutputFile, "utf8"),
      "existing=value\ntag=v1.10.0\n",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
