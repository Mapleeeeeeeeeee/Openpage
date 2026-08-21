import assert from "node:assert/strict";
import test from "node:test";
import { parseChecksums } from "./verify-assets.mjs";

const hash = "a".repeat(64);
const valid =
  [
    `${hash}  install-page.sh`,
    `${hash}  openpage-page-cli.tar.gz`,
    `${hash}  openpage-skills.tar.gz`,
  ].join("\n") + "\n";

test("checksum contract accepts exactly the three sorted fixed assets", () => {
  assert.deepEqual(
    [...parseChecksums(valid).keys()],
    ["install-page.sh", "openpage-page-cli.tar.gz", "openpage-skills.tar.gz"],
  );
});

test("checksum contract rejects ambiguous or incomplete rows", () => {
  assert.throws(
    () => parseChecksums(valid.replace("  install", " install")),
    /Invalid checksum row/u,
  );
  assert.throws(
    () => parseChecksums(valid.toUpperCase()),
    /Invalid checksum row/u,
  );
  assert.throws(
    () =>
      parseChecksums(valid.replace("openpage-skills.tar.gz", "unknown.tar.gz")),
    /Unknown checksum asset/u,
  );
  assert.throws(
    () => parseChecksums(valid.split("\n").slice(0, 2).join("\n") + "\n"),
    /exactly three/u,
  );
  assert.throws(
    () =>
      parseChecksums(
        valid.replace(
          `${hash}  openpage-skills.tar.gz`,
          `${hash}  install-page.sh`,
        ),
      ),
    /Duplicate checksum/u,
  );
});
