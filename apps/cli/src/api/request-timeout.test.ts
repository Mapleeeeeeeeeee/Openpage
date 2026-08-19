import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ARTIFACT_UPLOAD_TIMEOUT_MS,
  BROWSER_LAUNCH_TIMEOUT_MS,
  MANAGEMENT_REQUEST_TIMEOUT_MS,
  runWithTimeout,
} from "./request-timeout.js";

describe("request timeouts", () => {
  afterEach(() => vi.useRealTimers());

  it("exposes the documented named durations", () => {
    expect(MANAGEMENT_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(ARTIFACT_UPLOAD_TIMEOUT_MS).toBe(300_000);
    expect(BROWSER_LAUNCH_TIMEOUT_MS).toBe(10_000);
  });

  it("returns an operation result and clears its timer", async () => {
    vi.useFakeTimers();
    await expect(
      runWithTimeout(new AbortController().signal, 10, async () => "done"),
    ).resolves.toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("maps its own deadline to a transport timeout", async () => {
    vi.useFakeTimers();
    const result = runWithTimeout(
      new AbortController().signal,
      10,
      async (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    const assertion = expect(result).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      exitCode: 6,
      details: { timeoutMs: 10 },
    });
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
  });

  it("can wait for an aborted upload to release its body before returning", async () => {
    vi.useFakeTimers();
    let uploadSettled = false;
    const result = runWithTimeout(
      new AbortController().signal,
      10,
      async (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              queueMicrotask(() => {
                uploadSettled = true;
                reject(signal.reason);
              });
            },
            { once: true },
          );
        }),
      { waitForOperationAfterAbort: true },
    );

    const assertion = expect(result).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
    });
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    expect(uploadSettled).toBe(true);
  });

  it("preserves a parent cancellation", async () => {
    const parent = new AbortController();
    const reason = new DOMException("Interrupted", "AbortError");
    const result = runWithTimeout(parent.signal, 10_000, async (signal) => {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    });
    parent.abort(reason);
    await expect(result).rejects.toBe(reason);
  });

  it("rejects immediately when the parent is already aborted", async () => {
    const parent = new AbortController();
    const reason = new DOMException("Interrupted", "AbortError");
    parent.abort(reason);
    await expect(
      runWithTimeout(
        parent.signal,
        10_000,
        async () => new Promise(() => undefined),
      ),
    ).rejects.toBe(reason);
  });
});
