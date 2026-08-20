import { describe, expect, it } from "vitest";

import { readPackageVersion } from "./package-metadata.js";

describe("CLI package metadata", () => {
  it("reads the version from a package manifest without a copied literal", () => {
    expect(readPackageVersion({ version: "9.8.7-fixture" })).toBe(
      "9.8.7-fixture",
    );
  });

  it.each([{}, { version: "" }, { version: 1 }, null])(
    "fails fast for an invalid package manifest: %j",
    (manifest) => {
      expect(() => readPackageVersion(manifest)).toThrow(
        "The CLI package manifest must declare a version.",
      );
    },
  );
});
