import { describe, expect, it } from "vitest";

import { CliError } from "../cli-error.js";
import { createRenderer } from "./renderer.js";

function outputBuffer() {
  let value = "";
  return {
    stream: { write: (chunk: string) => (value += chunk) },
    value: () => value,
  };
}

describe("renderer", () => {
  it.each([
    ["human", "Done\n", "", "Done"],
    ["quiet", "https://example.test/s/demo/\n", "", "Done"],
  ] as const)("renders %s success", (mode, expectedOut, expectedErr) => {
    const stdout = outputBuffer();
    const stderr = outputBuffer();
    createRenderer(mode, stdout.stream, stderr.stream).renderSuccess({
      data: { id: 1 },
      humanLines: ["Done"],
      artifactUrl: "https://example.test/s/demo/",
    });
    expect(stdout.value()).toBe(expectedOut);
    expect(stderr.value()).toBe(expectedErr);
  });

  it("renders one JSON document for success", () => {
    const stdout = outputBuffer();
    const stderr = outputBuffer();
    createRenderer("json", stdout.stream, stderr.stream).renderSuccess({
      data: { id: 1 },
      humanLines: [],
    });
    expect(JSON.parse(stdout.value())).toEqual({ ok: true, data: { id: 1 } });
    expect(stderr.value()).toBe("");
  });

  it("renders an explicitly public command document without the generic envelope", () => {
    const stdout = outputBuffer();
    const page = { events: [], nextCursor: "opaque" };
    createRenderer("json", stdout.stream, outputBuffer().stream).renderSuccess({
      data: page,
      jsonDocument: page,
      humanLines: [],
    });
    expect(JSON.parse(stdout.value())).toEqual(page);
  });

  it.each(["human", "quiet"] as const)(
    "writes %s errors only to stderr",
    (mode) => {
      const stdout = outputBuffer();
      const stderr = outputBuffer();
      createRenderer(mode, stdout.stream, stderr.stream).renderError(
        new CliError("USAGE_ERROR", "Bad input"),
      );
      expect(stdout.value()).toBe("");
      expect(stderr.value()).toBe("USAGE_ERROR: Bad input\n");
    },
  );

  it("renders one JSON error with required details object", () => {
    const stdout = outputBuffer();
    const stderr = outputBuffer();
    createRenderer("json", stdout.stream, stderr.stream).renderError(
      new CliError("SITE_NOT_FOUND", "Missing"),
    );
    expect(JSON.parse(stdout.value())).toEqual({
      ok: false,
      error: { code: "SITE_NOT_FOUND", message: "Missing", details: {} },
    });
    expect(stderr.value()).toBe("");
  });

  it("renders a server request ID in human and JSON errors without changing local errors", () => {
    const serverError = new CliError(
      "SITE_NOT_FOUND",
      "Missing",
      { siteId: "site" },
      {
        requestId: "req-42",
      },
    );
    const humanOut = outputBuffer();
    const humanErr = outputBuffer();
    createRenderer("human", humanOut.stream, humanErr.stream).renderError(
      serverError,
    );
    expect(humanErr.value()).toBe(
      "SITE_NOT_FOUND: Missing\nRequest ID: req-42\n",
    );

    const jsonOut = outputBuffer();
    createRenderer("json", jsonOut.stream, outputBuffer().stream).renderError(
      serverError,
    );
    expect(JSON.parse(jsonOut.value())).toEqual({
      ok: false,
      error: {
        code: "SITE_NOT_FOUND",
        message: "Missing",
        details: { siteId: "site", requestId: "req-42" },
      },
    });
  });

  it("rejects quiet success without an Artifact URL", () => {
    const stdout = outputBuffer();
    expect(() =>
      createRenderer(
        "quiet",
        stdout.stream,
        outputBuffer().stream,
      ).renderSuccess({ data: {}, humanLines: [] }),
    ).toThrow("Quiet output requires");
  });
});
