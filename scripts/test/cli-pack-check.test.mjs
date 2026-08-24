import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  expectedCliPackFiles,
  SUPPORTED_NODE_ENGINE,
  verifyCliPack,
} from "../cli-pack-check.mjs";

const licenseBytes = await readFile(new URL("../../LICENSE", import.meta.url));

const validPack = () => ({
  sourcePackage: {
    version: "9.8.7-fixture",
    license: "Apache-2.0",
    engines: { node: SUPPORTED_NODE_ENGINE },
  },
  manifest: {
    name: "@static-html-publishing/cli",
    version: "9.8.7-fixture",
    files: expectedCliPackFiles.map((path) => ({ path })),
  },
  packedPackage: {
    version: "9.8.7-fixture",
    license: "Apache-2.0",
    bin: { page: "./dist/main.js" },
    engines: { node: SUPPORTED_NODE_ENGINE },
  },
  mainSource: "#!/usr/bin/env node\nexport {};\n",
  mainMode: 0o100755,
  licenseBytes,
});

test("CLI pack verifier accepts only the declared runtime package", () => {
  assert.doesNotThrow(() => verifyCliPack(validPack()));
});

test("CLI pack verifier rejects a missing page bin target", () => {
  const pack = validPack();
  pack.manifest.files = pack.manifest.files.filter(
    ({ path }) => path !== "dist/main.js",
  );
  assert.throws(() => verifyCliPack(pack), /exact runtime allowlist/u);
});

test("CLI pack verifier rejects undeclared dist output", () => {
  const pack = validPack();
  pack.manifest.files.push({ path: "dist/debug.js" });
  assert.throws(() => verifyCliPack(pack), /exact runtime allowlist/u);
});

test("CLI pack verifier rejects an incorrect bin mapping", () => {
  const pack = validPack();
  pack.packedPackage.bin.page = "./dist/cli.js";
  assert.throws(() => verifyCliPack(pack));
});

test("CLI pack verifier rejects a missing page bin mapping", () => {
  const pack = validPack();
  delete pack.packedPackage.bin.page;
  assert.throws(() => verifyCliPack(pack));
});

test("CLI pack verifier rejects manifest version drift", () => {
  const pack = validPack();
  pack.manifest.version = "9.8.6-stale";
  assert.throws(() => verifyCliPack(pack));
});

test("CLI pack verifier rejects a modified license or manifest license drift", () => {
  assert.throws(() =>
    verifyCliPack({ ...validPack(), licenseBytes: Buffer.from("modified\n") }),
  );
  const pack = validPack();
  pack.packedPackage.license = "MIT";
  assert.throws(() => verifyCliPack(pack));
});

test("CLI pack verifier rejects packed package version drift", () => {
  const pack = validPack();
  pack.packedPackage.version = "9.8.6-stale";
  assert.throws(() => verifyCliPack(pack));
});

test("CLI pack verifier rejects runtime manifest drift", () => {
  const sourceDrift = validPack();
  sourceDrift.sourcePackage.engines.node = ">=24";
  assert.throws(() => verifyCliPack(sourceDrift));

  const packedDrift = validPack();
  packedDrift.packedPackage.engines.node = ">=24";
  assert.throws(() => verifyCliPack(packedDrift));
});

test("CLI pack verifier rejects a non-executable target or missing shebang", () => {
  assert.throws(() => verifyCliPack({ ...validPack(), mainMode: 0o100644 }));
  assert.throws(() =>
    verifyCliPack({ ...validPack(), mainSource: "export {};\n" }),
  );
});
