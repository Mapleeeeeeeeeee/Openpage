import { describe, expect, it } from "vitest";

import {
  MAX_SITE_RETENTION_DAYS,
  MIN_SITE_RETENTION_DAYS,
  RETENTION_GRACE_DAYS,
  SUGGESTED_SITE_RETENTION_DAYS,
  activeLifecycleSchema,
  createDeploymentFieldsSchema,
  createSiteFieldsSchema,
  deploymentResponseSchema,
  expiredLifecycleSchema,
  retentionPolicySchema,
  siteDetailResponseSchema,
  siteSummaryResponseSchema,
  slugSchema,
  updateRetentionRequestSchema,
  utcDateTimeSchema,
} from "../src/site-contracts.js";

const siteId = "2676c1d6-77b6-4df8-8dd2-11af0a3168ea";
const deploymentId = "9ce79c34-3dd2-41e2-9dea-5a1742bf3e99";

describe("slugSchema", () => {
  it.each(["a", "welcome", "team-report-2026", `a${"b".repeat(61)}z`])(
    "accepts a valid slug: %s",
    (slug) => {
      expect(slugSchema.safeParse(slug).success).toBe(true);
    },
  );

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
    expect(
      utcDateTimeSchema.safeParse("2026-08-14T08:30:00.000Z").success,
    ).toBe(true);
  });

  it("rejects an offset date-time", () => {
    expect(
      utcDateTimeSchema.safeParse("2026-08-14T16:30:00+08:00").success,
    ).toBe(false);
  });
});

describe("retentionPolicySchema", () => {
  it("defines the product retention invariants", () => {
    expect({
      minimum: MIN_SITE_RETENTION_DAYS,
      maximum: MAX_SITE_RETENTION_DAYS,
      suggestedFiniteInput: SUGGESTED_SITE_RETENTION_DAYS,
      grace: RETENTION_GRACE_DAYS,
    }).toEqual({
      minimum: 1,
      maximum: 365,
      suggestedFiniteInput: 14,
      grace: 3,
    });
  });

  it.each([MIN_SITE_RETENTION_DAYS, MAX_SITE_RETENTION_DAYS])(
    "accepts the finite boundary of %i day(s)",
    (days) => {
      const policy = { mode: "finite", days };

      expect(retentionPolicySchema.parse(policy)).toEqual(policy);
      expect(updateRetentionRequestSchema.parse(policy)).toEqual(policy);
    },
  );

  it("accepts a forever policy", () => {
    expect(retentionPolicySchema.parse({ mode: "forever" })).toEqual({
      mode: "forever",
    });
  });

  it.each([MIN_SITE_RETENTION_DAYS - 1, MAX_SITE_RETENTION_DAYS + 1, 1.5])(
    "rejects an invalid finite value: %s",
    (days) => {
      expect(
        retentionPolicySchema.safeParse({ mode: "finite", days }).success,
      ).toBe(false);
    },
  );

  it.each([
    { mode: "finite", days: 14, unexpected: true },
    { mode: "forever", days: 14 },
  ])("rejects contradictory or extra policy fields: %o", (policy) => {
    expect(retentionPolicySchema.safeParse(policy).success).toBe(false);
  });
});

describe("multipart create and deployment fields", () => {
  it("allows fire-and-forget create while preserving custom metadata", () => {
    expect(createSiteFieldsSchema.parse({})).toEqual({});
    expect(
      createSiteFieldsSchema.parse({
        name: " Report ",
        slug: "report",
        label: " First ",
        retentionDays: "30",
      }),
    ).toEqual({
      name: "Report",
      slug: "report",
      label: "First",
      retentionDays: "30",
    });
  });

  it.each([
    { retentionDays: "30", forever: "true" },
    { retentionDays: "0" },
    { retentionDays: "366" },
    { retentionDays: "1.5" },
    { forever: "false" },
  ])(
    "rejects contradictory or invalid create retention fields: %o",
    (fields) => {
      expect(createSiteFieldsSchema.safeParse(fields).success).toBe(false);
    },
  );

  it("requires stale-state context for every deployment update", () => {
    expect(createDeploymentFieldsSchema.safeParse({}).success).toBe(false);
    expect(
      createDeploymentFieldsSchema.parse({
        label: " Mobile fix ",
        expectedActiveDeploymentId: deploymentId,
        force: "true",
      }),
    ).toEqual({
      label: "Mobile fix",
      expectedActiveDeploymentId: deploymentId,
      force: "true",
    });
  });

  it.each([
    { name: "Report\u001b]8;;https://evil.test\u0007link" },
    { label: "release\u009b31m" },
  ])("rejects terminal controls before metadata reaches storage: %o", (fields) => {
    expect(createSiteFieldsSchema.safeParse(fields).success).toBe(false);
  });
});

describe("siteLifecycleSchema variants", () => {
  const lastActivityAt = "2026-08-14T08:30:00.000Z";

  it("requires the complete active lifecycle shape", () => {
    const lifecycle = {
      status: "active",
      lastActivityAt,
      expiresAt: "2026-08-28T08:30:00.000Z",
    };

    expect(activeLifecycleSchema.parse(lifecycle)).toEqual(lifecycle);
    expect(
      activeLifecycleSchema.safeParse({
        status: "active",
        lastActivityAt,
      }).success,
    ).toBe(false);
  });

  it("requires the complete expired lifecycle shape", () => {
    const lifecycle = {
      status: "expired",
      lastActivityAt,
      expiredAt: "2026-08-28T08:30:00.000Z",
      purgeAfter: "2026-08-31T08:30:00.000Z",
    };

    expect(expiredLifecycleSchema.parse(lifecycle)).toEqual(lifecycle);
    expect(
      expiredLifecycleSchema.safeParse({
        status: "expired",
        lastActivityAt,
        expiredAt: "2026-08-28T08:30:00.000Z",
      }).success,
    ).toBe(false);
  });

  it.each([
    {
      status: "active",
      lastActivityAt,
      expiresAt: "2026-08-28T08:30:00.000Z",
      expiredAt: "2026-08-28T08:30:00.000Z",
    },
    {
      status: "expired",
      lastActivityAt,
      expiredAt: "2026-08-28T08:30:00.000Z",
      purgeAfter: "2026-08-31T08:30:00.000Z",
      expiresAt: "2026-08-28T08:30:00.000Z",
    },
  ])("rejects lifecycle fields from the other state: %o", (lifecycle) => {
    const schema =
      lifecycle.status === "active"
        ? activeLifecycleSchema
        : expiredLifecycleSchema;

    expect(schema.safeParse(lifecycle).success).toBe(false);
  });

  it("rejects a non-UTC lifecycle timestamp", () => {
    expect(
      activeLifecycleSchema.safeParse({
        status: "active",
        lastActivityAt: "2026-08-14T16:30:00+08:00",
        expiresAt: "2026-08-28T08:30:00.000Z",
      }).success,
    ).toBe(false);
  });
});

describe("site response contracts", () => {
  const deployment = {
    id: deploymentId,
    versionNumber: 1,
    label: "Initial deployment",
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
    retention: { mode: "finite", days: 14 },
    lifecycle: {
      status: "active",
      lastActivityAt: "2026-08-14T08:30:00.000Z",
      expiresAt: "2026-08-28T08:30:00.000Z",
    },
    deployments: [deployment],
  };

  it("parses a complete site detail response", () => {
    expect(siteDetailResponseSchema.parse(site)).toEqual(site);
  });

  it("accepts a system site response", () => {
    const parsed = siteDetailResponseSchema.parse({
      ...site,
      isSystem: true,
      retention: { mode: "forever" },
      lifecycle: {
        status: "active",
        lastActivityAt: "2026-08-14T08:30:00.000Z",
        expiresAt: null,
      },
    });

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

  it("requires a non-empty deployment label within the display limit", () => {
    const { label: _label, ...deploymentWithoutLabel } = deployment;

    expect(
      deploymentResponseSchema.safeParse(deploymentWithoutLabel).success,
    ).toBe(false);
    expect(
      deploymentResponseSchema.safeParse({ ...deployment, label: "" }).success,
    ).toBe(false);
    expect(
      deploymentResponseSchema.safeParse({
        ...deployment,
        label: "x".repeat(121),
      }).success,
    ).toBe(false);
  });

  it("makes legacy response controls visible without dropping the Site", () => {
    const parsed = siteDetailResponseSchema.parse({
      ...site,
      name: "Report\u001b]8;;https://evil.test\u0007link",
      deployments: [{ ...deployment, label: "release\u009b31m" }],
    });

    expect(parsed.name).toBe("Report�]8;;https://evil.test�link");
    expect(parsed.deployments[0]?.label).toBe("release�31m");
    expect(`${parsed.name}${parsed.deployments[0]?.label}`).not.toMatch(
      /\p{Cc}/u,
    );
  });

  it("allows ordinary Unicode and spaces in display text", () => {
    const parsed = siteDetailResponseSchema.parse({
      ...site,
      name: "季度報告 甲",
      deployments: [{ ...deployment, label: "手機版 修正" }],
    });

    expect(parsed.name).toBe("季度報告 甲");
    expect(parsed.deployments[0]?.label).toBe("手機版 修正");
  });

  it.each([
    "not-a-url",
    "https://pages.example/s/other/",
    "https://user@pages.example/s/welcome/",
    "https://pages.example/s/welcome/?preview=1",
    "https://pages.example/s/welcome/#section",
    "file:///s/welcome/",
    "https://pages.example/s/welcome",
    "https://pages.example/s/welcome%2Fextra/",
  ])("rejects a non-canonical Artifact URL: %s", (artifactUrl) => {
    expect(
      siteDetailResponseSchema.safeParse({ ...site, artifactUrl }).success,
    ).toBe(false);
  });

  it.each([
    "https://pages.example/s/welcome/",
    "http://127.0.0.1:3001/s/welcome/",
  ])("accepts a canonical HTTP(S) Artifact URL: %s", (artifactUrl) => {
    expect(
      siteDetailResponseSchema.safeParse({ ...site, artifactUrl }).success,
    ).toBe(true);
  });

  it.each(["retention", "lifecycle"])(
    "rejects a site response that omits required %s fields",
    (field) => {
      const siteWithoutField = { ...site } as Record<string, unknown>;
      delete siteWithoutField[field];

      expect(siteDetailResponseSchema.safeParse(siteWithoutField).success).toBe(
        false,
      );
    },
  );

  it("requires a finite active site to have an expiry timestamp", () => {
    expect(
      siteSummaryResponseSchema.safeParse({
        ...site,
        lifecycle: { ...site.lifecycle, expiresAt: null },
      }).success,
    ).toBe(false);
  });

  it("requires a forever site to be active with a null expiry timestamp", () => {
    expect(
      siteSummaryResponseSchema.safeParse({
        ...site,
        retention: { mode: "forever" },
      }).success,
    ).toBe(false);

    expect(
      siteSummaryResponseSchema.safeParse({
        ...site,
        retention: { mode: "forever" },
        lifecycle: {
          status: "expired",
          lastActivityAt: "2026-08-14T08:30:00.000Z",
          expiredAt: "2026-08-28T08:30:00.000Z",
          purgeAfter: "2026-08-31T08:30:00.000Z",
        },
      }).success,
    ).toBe(false);
  });

  it("accepts an expired finite site without an expiresAt field", () => {
    const expiredSite = {
      ...site,
      lifecycle: {
        status: "expired",
        lastActivityAt: "2026-08-14T08:30:00.000Z",
        expiredAt: "2026-08-28T08:30:00.000Z",
        purgeAfter: "2026-08-31T08:30:00.000Z",
      },
    };

    expect(siteDetailResponseSchema.parse(expiredSite)).toEqual(expiredSite);
  });
});
