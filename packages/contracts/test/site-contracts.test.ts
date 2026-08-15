import { describe, expect, it } from "vitest";

import {
  deploymentResponseSchema,
  siteDetailResponseSchema,
  slugSchema,
  utcDateTimeSchema,
} from "../src/site-contracts.js";

const siteId = "2676c1d6-77b6-4df8-8dd2-11af0a3168ea";
const deploymentId = "9ce79c34-3dd2-41e2-9dea-5a1742bf3e99";

describe("slugSchema", () => {
  it.each([
    "a",
    "welcome",
    "team-report-2026",
    `a${"b".repeat(61)}z`,
  ])("accepts a valid slug: %s", (slug) => {
    expect(slugSchema.safeParse(slug).success).toBe(true);
  });

  it.each([
    "",
    "Uppercase",
    "-leading",
    "trailing-",
    "two--hyphens?",
    `a${"b".repeat(63)}`,
  ])("rejects an invalid slug: %s", (slug) => {
    expect(slugSchema.safeParse(slug).success).toBe(false);
  });
});

describe("UTC date-time contract", () => {
  it("accepts a UTC ISO 8601 value", () => {
    expect(utcDateTimeSchema.safeParse("2026-08-14T08:30:00.000Z").success).toBe(
      true,
    );
  });

  it("rejects an offset date-time", () => {
    expect(utcDateTimeSchema.safeParse("2026-08-14T16:30:00+08:00").success).toBe(
      false,
    );
  });
});

describe("site response contracts", () => {
  const deployment = {
    id: deploymentId,
    versionNumber: 1,
    sourceKind: "html",
    sourceFilename: "index.html",
    fileCount: 1,
    totalBytes: 42,
    createdAt: "2026-08-14T08:30:00.000Z",
    isActive: true,
  };

  const site = {
    id: siteId,
    name: "Welcome",
    slug: "welcome",
    isSystem: false,
    artifactUrl: "http://127.0.0.1:3001/s/welcome/",
    activeDeploymentId: deploymentId,
    createdAt: "2026-08-14T08:30:00.000Z",
    updatedAt: "2026-08-14T08:30:00.000Z",
    deployments: [deployment],
  };

  it("parses a complete site detail response", () => {
    expect(siteDetailResponseSchema.parse(site)).toEqual(site);
  });

  it("accepts a system site response", () => {
    const parsed = siteDetailResponseSchema.parse({ ...site, isSystem: true });

    expect(parsed.isSystem).toBe(true);
  });

  it("rejects a site response that omits the system marker", () => {
    const { isSystem: _isSystem, ...siteWithoutSystemMarker } = site;

    expect(
      siteDetailResponseSchema.safeParse(siteWithoutSystemMarker).success,
    ).toBe(false);
  });

  it("rejects deployment counters outside their domain", () => {
    expect(
      deploymentResponseSchema.safeParse({
        ...deployment,
        versionNumber: 0,
        totalBytes: -1,
      }).success,
    ).toBe(false);
  });
});
