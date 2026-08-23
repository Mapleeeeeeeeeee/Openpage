import { describe, expect, it } from "vitest";
import { ZodError } from "zod";

import { loadConfig } from "./config.js";
import { startupDiagnosticForError } from "./main.js";

describe("startupDiagnosticForError", () => {
  it("uses stable issue identifiers when validation messages change", () => {
    const samePublicHost = captureError(() =>
      loadConfig({
        MANAGEMENT_PUBLIC_URL: "http://same.example.test",
        ARTIFACT_PUBLIC_BASE_URL: "http://same.example.test",
      }),
    );
    const invalidMetricsHost = captureError(() =>
      loadConfig({ METRICS_HOST: "/private/metrics-host-marker" }),
    );

    expect(startupDiagnosticForError(withChangedMessages(samePublicHost))).toBe(
      "CONFIG_PUBLIC_HOST_CONFLICT",
    );
    expect(
      startupDiagnosticForError(withChangedMessages(invalidMetricsHost)),
    ).toBe("CONFIG_METRICS_HOST_INVALID");
  });

  it("keeps the generic startup classification for unrelated validation and runtime errors", () => {
    const invalidPort = captureError(() =>
      loadConfig({ MANAGEMENT_PORT: "not-a-port" }),
    );

    expect(startupDiagnosticForError(withChangedMessages(invalidPort))).toBe(
      "STARTUP_FAILED",
    );
    expect(startupDiagnosticForError(new Error("listener failed"))).toBe(
      "STARTUP_FAILED",
    );
  });
});

function captureError(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error: unknown) {
    return error;
  }
  throw new Error("Expected operation to fail");
}

function withChangedMessages(error: unknown): ZodError {
  expect(error).toBeInstanceOf(ZodError);
  return new ZodError(
    (error as ZodError).issues.map((issue) => ({
      ...issue,
      message: "Replacement display wording",
    })),
  );
}
