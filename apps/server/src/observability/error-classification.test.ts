import { describe, expect, it } from "vitest";

import { classifyOperationalError } from "./error-classification.js";
import { ExpireDueSitesError } from "../repositories/site-repository.js";

describe("operational error classification", () => {
  it("classifies cleanup-pending Audit queries as expected retryable information", () => {
    expect(
      classifyOperationalError({
        statusCode: 503,
        errorCode: "AUDIT_QUERY_TEMPORARILY_UNAVAILABLE",
        error: null,
      }),
    ).toEqual({
      level: "info",
      component: "audit",
      diagnostic: null,
      retryable: true,
    });
  });

  it.each([
    [
      200,
      null,
      undefined,
      undefined,
      { level: "info", component: "http", retryable: false, diagnostic: null },
    ],
    [
      400,
      "INVALID_INPUT",
      undefined,
      "publishing",
      {
        level: "info",
        component: "publishing",
        retryable: false,
        diagnostic: "EXPECTED_DOMAIN_REJECTION",
      },
    ],
    [
      404,
      "SITE_NOT_FOUND",
      undefined,
      undefined,
      {
        level: "info",
        component: "http",
        retryable: false,
        diagnostic: "EXPECTED_DOMAIN_REJECTION",
      },
    ],
    [
      409,
      "SITE_EXPIRED",
      undefined,
      undefined,
      {
        level: "info",
        component: "http",
        retryable: false,
        diagnostic: "EXPECTED_DOMAIN_REJECTION",
      },
    ],
    [
      413,
      "LIMIT_EXCEEDED",
      undefined,
      "storage",
      {
        level: "warn",
        component: "storage",
        retryable: false,
        diagnostic: "UPLOAD_POLICY_REJECTION",
      },
    ],
    [
      422,
      "INVALID_ARTIFACT",
      undefined,
      undefined,
      {
        level: "warn",
        component: "http",
        retryable: false,
        diagnostic: "UPLOAD_POLICY_REJECTION",
      },
    ],
    [
      500,
      "INTERNAL_ERROR",
      undefined,
      "publishing",
      {
        level: "error",
        component: "publishing",
        retryable: false,
        diagnostic: "UNEXPECTED_FAILURE",
      },
    ],
    [
      503,
      "AUDIT_QUERY_TEMPORARILY_UNAVAILABLE",
      undefined,
      "http",
      { level: "info", component: "audit", retryable: true, diagnostic: null },
    ],
    [
      500,
      "INTERNAL_ERROR",
      "SQLITE_BUSY",
      "storage",
      {
        level: "warn",
        component: "database",
        retryable: true,
        diagnostic: "SQLITE_BUSY",
      },
    ],
    [
      500,
      "INTERNAL_ERROR",
      "SQLITE_LOCKED",
      "publishing",
      {
        level: "warn",
        component: "database",
        retryable: true,
        diagnostic: "SQLITE_BUSY",
      },
    ],
    [
      500,
      "INTERNAL_ERROR",
      "ETIMEDOUT",
      "storage",
      {
        level: "warn",
        component: "storage",
        retryable: true,
        diagnostic: "UNEXPECTED_FAILURE",
      },
    ],
    [
      500,
      "INTERNAL_ERROR",
      "UND_ERR_CONNECT_TIMEOUT",
      "publishing",
      {
        level: "warn",
        component: "publishing",
        retryable: true,
        diagnostic: "UNEXPECTED_FAILURE",
      },
    ],
    [
      500,
      "INTERNAL_ERROR",
      "UND_ERR_HEADERS_TIMEOUT",
      undefined,
      {
        level: "warn",
        component: "http",
        retryable: true,
        diagnostic: "UNEXPECTED_FAILURE",
      },
    ],
    [
      500,
      "INTERNAL_ERROR",
      "UND_ERR_BODY_TIMEOUT",
      "storage",
      {
        level: "warn",
        component: "storage",
        retryable: true,
        diagnostic: "UNEXPECTED_FAILURE",
      },
    ],
  ] as const)(
    "classifies HTTP %i",
    (statusCode, errorCode, systemCode, component, expected) => {
      const error =
        systemCode === undefined
          ? null
          : Object.assign(new Error("private"), { code: systemCode });
      expect(
        classifyOperationalError({
          statusCode,
          errorCode,
          error,
          ...(component === undefined ? {} : { component }),
        }),
      ).toEqual(expected);
    },
  );

  it("classifies SQLite busy through an expiration wrapper cause", () => {
    const sqliteBusy = Object.assign(new Error("private"), {
      code: "SQLITE_BUSY",
    });

    expect(
      classifyOperationalError({
        statusCode: 500,
        errorCode: "INTERNAL_ERROR",
        error: new ExpireDueSitesError([], sqliteBusy),
      }),
    ).toEqual({
      level: "warn",
      component: "database",
      diagnostic: "SQLITE_BUSY",
      retryable: true,
    });
  });

  it("classifies a timeout through a wrapper with an unrelated code", () => {
    const timeout = Object.assign(new Error("private"), {
      code: "ETIMEDOUT",
    });
    const wrapper = Object.assign(new Error("wrapper", { cause: timeout }), {
      code: "WRAPPER_FAILURE",
    });

    expect(
      classifyOperationalError({
        statusCode: 500,
        errorCode: "INTERNAL_ERROR",
        error: wrapper,
        component: "storage",
      }),
    ).toEqual({
      level: "warn",
      component: "storage",
      diagnostic: "UNEXPECTED_FAILURE",
      retryable: true,
    });
  });
});
