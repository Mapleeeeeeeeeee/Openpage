import { describe, expect, it } from "vitest";

import {
  ArtifactEntryManifest,
  ArtifactPolicyError,
  PUBLISHED_CONTENT_TYPES,
  contentTypeForPath,
  isAllowedFilePath,
  validateArtifactEntryPath,
  validateZipEntryMetadata,
} from "./artifact-entry-policy.js";

const limits = { maxPathBytes: 240, maxPathDepth: 20 };

describe("artifact entry paths", () => {
  it.each([
    ["empty", "", "file"],
    ["absolute", "/index.html", "file"],
    ["Windows absolute", "C:/index.html", "file"],
    ["backslash", "assets\\app.js", "file"],
    ["NUL", "bad\0name.txt", "file"],
    ["parent traversal", "../index.html", "file"],
    ["current segment", "assets/./app.js", "file"],
    ["empty segment", "assets//app.js", "file"],
    ["root directory", "/", "directory"],
    ["file directory marker", "index.html/", "file"],
    ["dotfile", ".env", "file"],
    ["nested dotfile", "assets/.secret.txt", "file"],
    ["macOS metadata", "__MACOSX/file.txt", "file"],
  ] as const)("rejects %s paths", (_name, rawPath, kind) => {
    expect(() => validateArtifactEntryPath(rawPath, kind, limits)).toThrow(
      ArtifactPolicyError,
    );
  });

  it("normalizes Unicode paths to NFC", () => {
    expect(validateArtifactEntryPath("cafe\u0301.txt", "file", limits)).toEqual(
      {
        relativePath: "caf\u00e9.txt",
        segments: ["caf\u00e9.txt"],
      },
    );
  });

  it.each([
    [
      "path depth",
      "a/b/index.html",
      { maxPathBytes: 240, maxPathDepth: 2 },
      "pathDepth",
    ],
    [
      "path bytes",
      "long-name.html",
      { maxPathBytes: 5, maxPathDepth: 20 },
      "pathBytes",
    ],
  ])(
    "reports the exact %s limit",
    (_name, rawPath, pathLimits, expectedLimit) => {
      try {
        validateArtifactEntryPath(rawPath, "file", pathLimits);
        throw new Error("Expected artifact path validation to fail");
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(ArtifactPolicyError);
        expect((error as ArtifactPolicyError).failure).toBe("limit");
        expect((error as ArtifactPolicyError).details?.limit).toBe(
          expectedLimit,
        );
      }
    },
  );
});

describe("published file allowlist", () => {
  it("exposes an immutable extension registry", () => {
    expect(Object.isFrozen(PUBLISHED_CONTENT_TYPES)).toBe(true);
    expect(PUBLISHED_CONTENT_TYPES[".html"]).toBe("text/html; charset=utf-8");
    expect(PUBLISHED_CONTENT_TYPES[".woff2"]).toBe("font/woff2");
  });

  it.each([
    ["index.HTML", true, "text/html; charset=utf-8"],
    ["assets/app.js", true, "text/javascript; charset=utf-8"],
    ["asset.WOFF2", true, "font/woff2"],
    ["README", false, null],
    ["payload.exe", false, null],
    [".hidden.html", false, "text/html; charset=utf-8"],
  ])("classifies %s", (filename, expectedAllowed, expectedType) => {
    expect(isAllowedFilePath(filename)).toBe(expectedAllowed);
    expect(contentTypeForPath(filename)).toBe(expectedType);
  });
});

describe("artifact manifest", () => {
  it("accepts a root index and nested allowed assets", () => {
    const manifest = new ArtifactEntryManifest(limits);
    manifest.register("index.html", "file");
    manifest.register("assets/", "directory");
    manifest.register("assets/app.js", "file");
    expect(manifest.hasRootIndex()).toBe(true);
    expect(() => manifest.assertHasRootIndex()).not.toThrow();
  });

  it.each([
    {
      name: "exact duplicate",
      entries: [
        ["index.html", "file"],
        ["index.html", "file"],
      ],
    },
    {
      name: "case-insensitive collision",
      entries: [
        ["index.html", "file"],
        ["INDEX.HTML", "file"],
      ],
    },
    {
      name: "Unicode-normalized collision",
      entries: [
        ["index.html", "file"],
        ["caf\u00e9.txt", "file"],
        ["cafe\u0301.txt", "file"],
      ],
    },
    {
      name: "file before child",
      entries: [
        ["index.html", "file"],
        ["assets", "file"],
        ["assets/app.js", "file"],
      ],
    },
    {
      name: "child before file",
      entries: [
        ["index.html", "file"],
        ["assets/app.js", "file"],
        ["assets", "file"],
      ],
    },
    {
      name: "unsupported extension",
      entries: [
        ["index.html", "file"],
        ["payload.exe", "file"],
      ],
    },
  ] as const)("rejects $name", ({ entries }) => {
    const manifest = new ArtifactEntryManifest(limits);
    expect(() => {
      for (const [entryPath, kind] of entries) {
        manifest.register(entryPath, kind);
      }
    }).toThrow(ArtifactPolicyError);
  });

  it.each([
    [["nested/index.html", "file"]],
    [["INDEX.HTML", "file"]],
    [["index.html", "directory"]],
  ] as const)("requires an exact regular root index for %j", (entries) => {
    const manifest = new ArtifactEntryManifest(limits);
    for (const [entryPath, kind] of entries) {
      manifest.register(entryPath, kind);
    }
    expect(manifest.hasRootIndex()).toBe(false);
    expect(() => manifest.assertHasRootIndex()).toThrowError(
      "ZIP archive must contain index.html at its root",
    );
  });

  it("validates a large flat manifest without scanning prior entries for descendants", () => {
    const originalKeys = Map.prototype.keys;
    let iteratorSteps = 0;
    Map.prototype.keys = function trackedKeys<TKey, TValue>(
      this: Map<TKey, TValue>,
    ): MapIterator<TKey> {
      const iterator = originalKeys.call(this) as MapIterator<TKey>;
      return {
        next(): IteratorResult<TKey> {
          iteratorSteps += 1;
          return iterator.next();
        },
        [Symbol.iterator]() {
          return this;
        },
        [Symbol.dispose]() {
          iterator[Symbol.dispose]();
        },
      } as MapIterator<TKey>;
    };

    try {
      const manifest = new ArtifactEntryManifest();
      manifest.register("index.html", "file");
      for (let index = 0; index < 10_000; index += 1) {
        manifest.register(`asset-${index}.js`, "file");
      }
      expect(iteratorSteps).toBeLessThan(20_000);
    } finally {
      Map.prototype.keys = originalKeys;
    }
  });
});

describe("ZIP entry metadata", () => {
  const regularFile = {
    fileName: "index.html",
    externalFileAttributes: 0o100644 << 16,
    generalPurposeBitFlag: 0,
    compressionMethod: 8,
  };

  it.each([
    ["regular file", regularFile, "file"],
    [
      "directory",
      {
        ...regularFile,
        fileName: "assets/",
        externalFileAttributes: 0o040755 << 16,
      },
      "directory",
    ],
    [
      "DOS file without a Unix mode",
      { ...regularFile, externalFileAttributes: 0, compressionMethod: 0 },
      "file",
    ],
  ] as const)("classifies %s", (_name, entry, expectedKind) => {
    expect(validateZipEntryMetadata(entry)).toBe(expectedKind);
  });

  it.each([
    ["traditional encryption", { generalPurposeBitFlag: 1 }],
    ["unsupported compression", { compressionMethod: 99 }],
    ["symlink", { externalFileAttributes: 0o120777 << 16 }],
    ["FIFO", { externalFileAttributes: 0o010644 << 16 }],
    [
      "directory mode without marker",
      { externalFileAttributes: 0o040755 << 16 },
    ],
    [
      "file mode with directory marker",
      { fileName: "index.html/", externalFileAttributes: 0o100644 << 16 },
    ],
  ] as const)("rejects %s", (_name, changes) => {
    expect(() =>
      validateZipEntryMetadata({ ...regularFile, ...changes }),
    ).toThrow(ArtifactPolicyError);
  });

  it("supports structural validation without copying server path limits", () => {
    const manifest = new ArtifactEntryManifest();
    manifest.register(`${"nested/".repeat(25)}asset.js`, "file");
    manifest.register("index.html", "file");
    expect(() => manifest.assertHasRootIndex()).not.toThrow();
  });
});
