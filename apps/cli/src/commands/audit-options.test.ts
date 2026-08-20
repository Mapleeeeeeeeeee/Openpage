import { describe, expect, it } from "vitest";

import { CliError } from "../cli-error.js";
import { parseAuditListOptions } from "./audit-options.js";

const NOW = Date.parse("2026-08-21T00:00:00.000Z");
const SITE_ID = "11111111-1111-4111-8111-111111111111";

describe("parseAuditListOptions", () => {
  it("converts a strict relative duration with the injected clock", () => {
    expect(
      parseAuditListOptions(
        {
          since: "24h",
          action: "site.deleted",
          resource: SITE_ID,
          outcome: "succeeded",
          limit: "500",
        },
        NOW,
      ),
    ).toEqual({
      since: NOW - 24 * 60 * 60 * 1_000,
      action: "site.deleted",
      resourceId: SITE_ID,
      outcome: "succeeded",
      limit: 500,
      cursor: null,
    });
  });

  it.each(["0h", "1.5h", "24hours", "-1d", " 1h", "1H"])(
    "rejects non-canonical duration %s",
    (since) => {
      expect(() => parseAuditListOptions({ since }, NOW)).toThrow(CliError);
    },
  );

  it.each(["0", "501", "1.5", "x"])(
    "rejects limit %s outside 1 through 500",
    (limit) => {
      expect(() => parseAuditListOptions({ limit }, NOW)).toThrow(
        /1 through 500/,
      );
    },
  );

  it("rejects filters combined with a continuation cursor", () => {
    expect(() =>
      parseAuditListOptions({ cursor: "opaque", resource: SITE_ID }, NOW),
    ).toThrow(/cannot be combined/);
  });

  it("rejects an empty or oversized opaque cursor before remote work", () => {
    expect(() => parseAuditListOptions({ cursor: "" }, NOW)).toThrow(
      /cursor is invalid/,
    );
    expect(() =>
      parseAuditListOptions({ cursor: "x".repeat(8_193) }, NOW),
    ).toThrow(/cursor is invalid/);
  });
});
