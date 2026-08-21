import assert from "node:assert/strict";
import test from "node:test";

import { CommandError, run } from "./command.mjs";

test("no-capture command retains only a bounded diagnostic tail", async () => {
  const result = await run(
    process.execPath,
    [
      "-e",
      'process.stdout.write("a".repeat(2 * 1024 * 1024) + "stdout-end"); process.stderr.write("b".repeat(2 * 1024 * 1024) + "stderr-end")',
    ],
    { capture: false, diagnosticTailBytes: 4096 },
  );
  assert.equal(Buffer.byteLength(result.stdout), 4096);
  assert.equal(Buffer.byteLength(result.stderr), 4096);
  assert.match(result.stdout, /stdout-end$/u);
  assert.match(result.stderr, /stderr-end$/u);
});

test("failed no-capture command reports the bounded diagnostic tail", async () => {
  await assert.rejects(
    run(
      process.execPath,
      [
        "-e",
        'process.stderr.write("discarded-build-log".repeat(10000) + "useful failure\\n"); process.exitCode = 7',
      ],
      { capture: false, diagnosticTailBytes: 1024 },
    ),
    (error) => {
      assert.equal(error instanceof CommandError, true);
      assert.equal(error.result.code, 7);
      assert.ok(Buffer.byteLength(error.result.stderr) <= 1024);
      assert.match(error.message, /useful failure/u);
      return true;
    },
  );
});
