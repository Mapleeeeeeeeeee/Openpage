import { describe, expect, it } from "vitest";

import {
  DEFAULT_API_URL,
  normalizeApiUrl,
  resolveApiUrl,
} from "./api-url.js";

describe("API URL", () => {
  it.each([
    ["http://localhost:3000", "http://localhost:3000"],
    ["https://pages.example/", "https://pages.example"],
    ["https://pages.example:8443", "https://pages.example:8443"],
  ])("normalizes %s", (value, expected) => {
    expect(normalizeApiUrl(value)).toBe(expected);
  });

  it.each([
    "",
    "pages.example",
    "ftp://pages.example",
    "https://user@pages.example",
    "https://pages.example/api",
    "https://pages.example/?x=1",
    "https://pages.example/#x",
  ])("rejects %s", (value) => {
    expect(() => normalizeApiUrl(value)).toThrowError(
      expect.objectContaining({ code: "INVALID_API_URL", exitCode: 2 }),
    );
  });

  it("uses command, environment, user, and default precedence", () => {
    expect(
      resolveApiUrl({
        commandValue: "https://command.example",
        environment: { PAGE_API_URL: "https://env.example" },
        userValue: "https://user.example",
      }),
    ).toEqual({ value: "https://command.example", source: "command" });
    expect(
      resolveApiUrl({
        environment: { PAGE_API_URL: "https://env.example" },
        userValue: "https://user.example",
      }),
    ).toEqual({ value: "https://env.example", source: "environment" });
    expect(resolveApiUrl({ environment: {}, userValue: "https://user.example" })).toEqual(
      { value: "https://user.example", source: "user" },
    );
    expect(resolveApiUrl({ environment: {}, userValue: null })).toEqual({
      value: DEFAULT_API_URL,
      source: "default",
    });
  });

  it("does not fall back when PAGE_API_URL is empty", () => {
    expect(() =>
      resolveApiUrl({
        environment: { PAGE_API_URL: "" },
        userValue: "https://user.example",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_API_URL" }));
  });
});
