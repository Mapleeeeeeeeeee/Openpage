import { describe, expect, it } from "vitest";

import {
  DEMO_SITE_IDENTITY,
  isOwnedDemoSite,
} from "./demo-identity.js";

describe("Demo ownership identity", () => {
  it.each([
    [{ ...DEMO_SITE_IDENTITY, isSystem: true }, true],
    [{ ...DEMO_SITE_IDENTITY, isSystem: false }, false],
    [{ isSystem: true, name: "Team demo", slug: "demo" }, false],
    [{ isSystem: true, name: DEMO_SITE_IDENTITY.name, slug: "demo-notes" }, false],
  ])("classifies site identity %o as %s", (candidate, expected) => {
    expect(isOwnedDemoSite(candidate)).toBe(expected);
  });
});
