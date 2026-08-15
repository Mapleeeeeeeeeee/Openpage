import { describe, expect, it } from "vitest";
import {
  RETENTION_GRACE_DAYS as SHARED_RETENTION_GRACE_DAYS,
} from "@static-html-publishing/contracts";

import {
  RETENTION_GRACE_DAYS,
  calculateExpiresAt,
  calculatePurgeAfter,
} from "./site-retention.js";

describe("calculateExpiresAt", () => {
  it.each([
    {
      description: "one day across a month boundary",
      activityAt: "2026-01-31T08:15:30.000Z",
      days: 1,
      expected: "2026-02-01T08:15:30.000Z",
    },
    {
      description: "the default fourteen days across a year boundary",
      activityAt: "2026-12-25T08:15:30.000Z",
      days: 14,
      expected: "2027-01-08T08:15:30.000Z",
    },
    {
      description: "365 days beginning on leap day",
      activityAt: "2024-02-29T08:15:30.000Z",
      days: 365,
      expected: "2025-02-28T08:15:30.000Z",
    },
  ])("adds finite retention: $description", ({ activityAt, days, expected }) => {
    expect(
      calculateExpiresAt(activityAt, { mode: "finite", days }),
    ).toBe(expected);
  });

  it("returns null for a forever policy", () => {
    expect(
      calculateExpiresAt("2026-08-14T08:15:30.000Z", { mode: "forever" }),
    ).toBeNull();
  });

  it.each(["not-a-date", "2026-08-14T16:15:30+08:00"])(
    "rejects a non-UTC ISO activity timestamp: %s",
    (activityAt) => {
      expect(() =>
        calculateExpiresAt(activityAt, { mode: "finite", days: 14 }),
      ).toThrow();
    },
  );
});

describe("calculatePurgeAfter", () => {
  it("uses the fixed three-day grace period across a leap-month boundary", () => {
    expect(RETENTION_GRACE_DAYS).toBe(SHARED_RETENTION_GRACE_DAYS);
    expect(calculatePurgeAfter("2024-02-27T23:45:00.000Z")).toBe(
      "2024-03-01T23:45:00.000Z",
    );
  });

  it("calculates purge timing from the shared grace period", () => {
    const expiredAt = "2026-08-14T08:15:30.000Z";
    const expectedPurgeAfter = new Date(
      Date.parse(expiredAt) + SHARED_RETENTION_GRACE_DAYS * 24 * 60 * 60 * 1_000,
    ).toISOString();

    expect(calculatePurgeAfter(expiredAt)).toBe(expectedPurgeAfter);
  });

  it("rejects a non-UTC ISO expiry timestamp", () => {
    expect(() => calculatePurgeAfter("2026-08-14T16:15:30+08:00")).toThrow();
  });
});
