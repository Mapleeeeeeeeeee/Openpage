import { describe, expect, it } from "vitest";

import { isAbortError, throwIfAborted } from "./artifact-errors.js";

describe("artifact cancellation", () => {
  it("uses a standard AbortError when a signal has a non-Error reason", () => {
    const controller = new AbortController();
    controller.abort(42);
    expect(() => throwIfAborted(controller.signal)).toThrowError(
      expect.objectContaining({ name: "AbortError" }),
    );
  });

  it.each([
    [new DOMException("stop", "AbortError"), true],
    [Object.assign(new Error("stop"), { name: "AbortError" }), true],
    [new Error("failure"), false],
    ["AbortError", false],
  ] as const)("classifies cancellation errors", (error, expected) => {
    expect(isAbortError(error)).toBe(expected);
  });
});
