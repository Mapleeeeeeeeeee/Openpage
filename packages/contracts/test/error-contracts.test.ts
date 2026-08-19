import { describe, expect, it } from "vitest";

import {
  errorCodeSchema,
  errorResponseSchema,
} from "../src/error-contracts.js";

describe("retention error codes", () => {
  it.each(["SITE_EXPIRED", "SITE_NOT_EXPIRED", "SYSTEM_SITE_IMMUTABLE"])(
    "accepts %s",
    (code) => {
      expect(errorCodeSchema.parse(code)).toBe(code);
    },
  );
});

describe("errorResponseSchema", () => {
  it("accepts documented details values", () => {
    const response = {
      error: {
        code: "LIMIT_EXCEEDED",
        message: "Upload is too large",
        details: {
          limit: 25_000_000,
          field: "artifact",
        },
      },
    };

    expect(errorResponseSchema.parse(response)).toEqual(response);
  });

  it("rejects unknown error codes", () => {
    expect(
      errorResponseSchema.safeParse({
        error: {
          code: "UNKNOWN",
          message: "Unknown error",
          details: {},
        },
      }).success,
    ).toBe(false);
  });

  it("requires details even when the documented error has no extra context", () => {
    expect(
      errorResponseSchema.safeParse({
        error: { code: "INTERNAL_ERROR", message: "Internal server error" },
      }).success,
    ).toBe(false);
    expect(
      errorResponseSchema.parse({
        error: {
          code: "INTERNAL_ERROR",
          message: "Internal server error",
          details: {},
        },
      }),
    ).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
        details: {},
      },
    });
  });
});
