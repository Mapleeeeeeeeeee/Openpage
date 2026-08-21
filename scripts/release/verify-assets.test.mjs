import assert from "node:assert/strict";
import test from "node:test";
import {
  ARCHIVE_ASSETS,
  CHECKSUM_TARGETS,
  INSTALLER_ASSET,
} from "./distribution-contract.mjs";
import { parseChecksums } from "./verify-assets.mjs";

const hash = "a".repeat(64);
const valid =
  CHECKSUM_TARGETS.map((name) => `${hash}  ${name}`).join("\n") + "\n";

test("checksum contract accepts exactly the three sorted fixed assets", () => {
  assert.deepEqual([...parseChecksums(valid).keys()], CHECKSUM_TARGETS);
});

test("checksum contract rejects ambiguous or incomplete rows", () => {
  assert.throws(
    () =>
      parseChecksums(
        valid.replace(`  ${INSTALLER_ASSET}`, ` ${INSTALLER_ASSET}`),
      ),
    /Invalid checksum row/u,
  );
  assert.throws(
    () => parseChecksums(valid.toUpperCase()),
    /Invalid checksum row/u,
  );
  assert.throws(
    () =>
      parseChecksums(valid.replace(ARCHIVE_ASSETS.skills, "unknown.tar.gz")),
    /Unknown checksum asset/u,
  );
  assert.throws(
    () => parseChecksums(valid.split("\n").slice(0, 2).join("\n") + "\n"),
    new RegExp(`exactly ${CHECKSUM_TARGETS.length}`, "u"),
  );
  assert.throws(
    () =>
      parseChecksums(
        valid.replace(
          `${hash}  ${ARCHIVE_ASSETS.skills}`,
          `${hash}  ${INSTALLER_ASSET}`,
        ),
      ),
    /Duplicate checksum/u,
  );
});
