import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const cliRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const fixture = path.join(
  cliRoot,
  "test",
  "fixtures",
  "artifact-memory-check.mjs",
);

describe("large artifact streaming", () => {
  it.each(["html", "zip"] as const)(
    "keeps a paused 128 MiB %s upload file-backed",
    async (kind) => {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ["--expose-gc", fixture, kind],
        { cwd: cliRoot, maxBuffer: 16 * 1_024, timeout: 20_000 },
      );
      expect(stderr).toBe("");
      const result = JSON.parse(stdout) as {
        payloadBytes: number;
        firstChunkBytes: number;
        completedWhilePaused: boolean;
        rssDelta: number;
        maximumRssDelta: number;
        temporaryEntries: string[];
      };
      expect(result).toMatchObject({
        payloadBytes: 128 * 1_024 * 1_024,
        completedWhilePaused: false,
        temporaryEntries: [],
      });
      expect(result.firstChunkBytes).toBeGreaterThan(0);
      expect(result.rssDelta).toBeLessThan(result.maximumRssDelta);
    },
    25_000,
  );
});
