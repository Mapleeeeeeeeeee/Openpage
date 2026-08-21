import { describe, expect, it } from "vitest";

import { loadConfig } from "./config.js";
import { startupDiagnosticForError } from "./main.js";

describe("startupDiagnosticForError", () => {
  it("distinguishes a public-host conflict from an invalid Metrics host", () => {
    const samePublicHost = captureError(() =>
      loadConfig({
        MANAGEMENT_PUBLIC_URL: "http://same.example.test",
        ARTIFACT_PUBLIC_BASE_URL: "http://same.example.test",
      }),
    );
    const invalidMetricsHost = captureError(() =>
      loadConfig({ METRICS_HOST: "/private/metrics-host-marker" }),
    );

    expect(startupDiagnosticForError(samePublicHost)).toBe(
      "CONFIG_PUBLIC_HOST_CONFLICT",
    );
    expect(startupDiagnosticForError(invalidMetricsHost)).toBe(
      "CONFIG_METRICS_HOST_INVALID",
    );
  });

  it("keeps the generic startup classification for unrelated errors", () => {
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
