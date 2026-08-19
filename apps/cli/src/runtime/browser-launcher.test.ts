import { afterEach, describe, expect, it, vi } from "vitest";

import { DefaultBrowserLauncher } from "./browser-launcher.js";

describe("DefaultBrowserLauncher", () => {
  afterEach(() => vi.useRealTimers());

  it("reports success only after the OS launcher accepts the URL", async () => {
    const opened: string[] = [];
    const launcher = new DefaultBrowserLauncher(async (url) => {
      opened.push(url);
    });
    await launcher.openArtifact(
      "https://pages.example/s/canonical/",
      new AbortController().signal,
    );
    expect(opened).toEqual(["https://pages.example/s/canonical/"]);
  });

  it.each([
    "file:///s/demo/",
    "https://user@pages.example/s/demo/",
    "https://pages.example/s/demo/?download=1",
  ])("does not pass an unsafe Artifact URL to the OS: %s", async (url) => {
    const openUrl = vi.fn(async () => undefined);
    const launcher = new DefaultBrowserLauncher(openUrl);

    await expect(
      launcher.openArtifact(url, new AbortController().signal),
    ).rejects.toMatchObject({
      code: "MALFORMED_RESPONSE",
      exitCode: 7,
    });
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("maps launcher rejection to OS integration failure", async () => {
    const launcher = new DefaultBrowserLauncher(async () => {
      throw new Error("no application");
    });
    await expect(
      launcher.openArtifact(
        "https://pages.example/s/demo/",
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: "BROWSER_OPEN_FAILED",
      exitCode: 8,
    });
  });

  it("maps launcher timeout to OS integration failure", async () => {
    vi.useFakeTimers();
    const launcher = new DefaultBrowserLauncher(
      async () => new Promise(() => undefined),
    );
    const result = launcher.openArtifact(
      "https://pages.example/s/demo/",
      new AbortController().signal,
    );
    const assertion = expect(result).rejects.toMatchObject({
      code: "BROWSER_OPEN_FAILED",
      exitCode: 8,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });

  it("preserves command cancellation", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Interrupted", "AbortError");
    const launcher = new DefaultBrowserLauncher(
      async () => new Promise(() => undefined),
    );
    const result = launcher.openArtifact(
      "https://pages.example/s/demo/",
      controller.signal,
    );
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
  });
});
