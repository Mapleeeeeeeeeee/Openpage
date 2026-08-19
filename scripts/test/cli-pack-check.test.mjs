import assert from "node:assert/strict";
import test from "node:test";

import { expectedCliPackFiles, verifyCliPack } from "../cli-pack-check.mjs";

const validPack = () => ({
  manifest: {
    name: "@static-html-publishing/cli",
    version: "0.1.0",
    files: expectedCliPackFiles.map((path) => ({ path })),
  },
  packedPackage: { bin: { page: "./dist/main.js" } },
  mainSource: "#!/usr/bin/env node\nexport {};\n",
  mainMode: 0o100755,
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

test("CLI pack verifier rejects a non-executable target or missing shebang", () => {
  assert.throws(() => verifyCliPack({ ...validPack(), mainMode: 0o100644 }));
  assert.throws(() =>
    verifyCliPack({ ...validPack(), mainSource: "export {};\n" }),
  );
});
