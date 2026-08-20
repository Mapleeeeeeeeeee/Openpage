import { describe, expect, it } from "vitest";

import { parseSiteTarget } from "./site-target.js";

describe("parseSiteTarget", () => {
  it("accepts a UUID", () => {
    expect(parseSiteTarget("550e8400-e29b-41d4-a716-446655440000")).toEqual({
      kind: "site-id",
      siteId: "550e8400-e29b-41d4-a716-446655440000",
    });
  });

  it.each([
    "https://pages.example/s/report/",
    "http://127.0.0.1:3001/s/demo/",
    "https://old-tunnel.example/s/my%2Dsite/",
  ])("accepts an exact Artifact URL: %s", (value) => {
    expect(parseSiteTarget(value)).toMatchObject({
      kind: "artifact-url",
      slug: value.includes("my%2Dsite")
        ? "my-site"
        : value.includes("report")
          ? "report"
          : "demo",
    });
  });

  it("normalizes the Artifact URL origin and path", () => {
    expect(parseSiteTarget("HTTPS://PAGES.EXAMPLE:443/s/my%2Dsite/")).toEqual({
      kind: "artifact-url",
      slug: "my-site",
      origin: "https://pages.example",
      pathname: "/s/my-site/",
    });
  });

  it.each([
    "not-a-target",
    "https://user:pass@pages.example/s/report/",
    "https://pages.example/s/report/?x=1",
    "https://pages.example/s/report/#x",
    "https://pages.example/s/report",
    "https://pages.example/x/report/",
    "https://pages.example/s/report/more/",
    "https://pages.example/s/report%2Fmore/",
    "https://pages.example/s/%E0%A4%A/",
    "ftp://pages.example/s/report/",
  ])("rejects an invalid target: %s", (value) => {
    expect(() => parseSiteTarget(value)).toThrowError(
      expect.objectContaining({ code: "INVALID_SITE_TARGET", exitCode: 2 }),
    );
  });
});
