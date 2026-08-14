import { describe, expect, it } from "vitest";

import { errorResponseSchema } from "../src/error-contracts.js";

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
        },
      }).success,
    ).toBe(false);
  });
});
