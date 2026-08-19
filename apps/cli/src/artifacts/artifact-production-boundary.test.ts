import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const artifactsDirectory = path.dirname(fileURLToPath(import.meta.url));

describe("artifact production streaming boundary", () => {
  it("does not import full-file readers or materialize complete payload buffers", async () => {
    const sourceFiles = (await readdir(artifactsDirectory))
      .filter(
        (filename) =>
          filename.endsWith(".ts") && !filename.endsWith(".test.ts"),
      )
      .sort();

    for (const filename of sourceFiles) {
      const source = await readFile(
        path.join(artifactsDirectory, filename),
        "utf8",
      );
      expect(source, filename).not.toMatch(/\breadFile(?:Sync)?\b/u);
      expect(source, filename).not.toMatch(
        /\.(?:arrayBuffer|bytes|text)\s*\(/u,
      );
      expect(source, filename).not.toMatch(
        /\bBuffer\s*\.\s*(?:alloc|concat|from|of)\s*\(/u,
      );
    }
  });
});
