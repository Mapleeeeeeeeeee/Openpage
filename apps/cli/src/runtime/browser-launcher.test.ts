import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";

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

  it("maps a launcher child nonzero exit to OS integration failure", async () => {
    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null;
    };
    child.exitCode = null;
    const launcher = new DefaultBrowserLauncher(async () => {
      setTimeout(() => {
        child.exitCode = 1;
        child.emit("close", 1);
      }, 0);
      return child as unknown as ChildProcess;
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

  it.each(["darwin", "win32"] as const)(
    "does not accept a late launcher child nonzero exit on %s",
    async (platform) => {
      vi.useFakeTimers();
      const child = new EventEmitter() as EventEmitter & {
        exitCode: number | null;
      };
      child.exitCode = null;
      const launcher = new DefaultBrowserLauncher(
        async () => {
          setTimeout(() => {
            child.exitCode = 1;
            child.emit("close", 1);
          }, 300);
          return child as unknown as ChildProcess;
        },
        { launchTimeoutMs: 500, platform },
      );
      const result = launcher.openArtifact(
        "https://pages.example/s/demo/",
        new AbortController().signal,
      );
      const assertion = expect(result).rejects.toMatchObject({
        code: "BROWSER_OPEN_FAILED",
        exitCode: 8,
      });

      await vi.advanceTimersByTimeAsync(300);
      await assertion;
    },
  );

  it.each(["linux", "freebsd"] as const)(
    "rejects a %s launcher nonzero exit before handoff",
    async (platform) => {
      vi.useFakeTimers();
      const child = new EventEmitter() as EventEmitter & {
        exitCode: number | null;
      };
      child.exitCode = null;
      const launcher = new DefaultBrowserLauncher(
        async () => {
          setTimeout(() => {
            child.exitCode = 1;
            child.emit("close", 1);
          }, 30);
          return child as unknown as ChildProcess;
        },
        {
          launchTimeoutMs: 500,
          linuxLaunchHandoffMs: 100,
          platform,
        },
      );
      const result = launcher.openArtifact(
        "https://pages.example/s/demo/",
        new AbortController().signal,
      );
      const assertion = expect(result).rejects.toMatchObject({
        code: "BROWSER_OPEN_FAILED",
        exitCode: 8,
      });

      await vi.advanceTimersByTimeAsync(30);
      await assertion;
    },
  );

  it("accepts a launcher child that already exited successfully", async () => {
    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null;
    };
    child.exitCode = 0;
    const launcher = new DefaultBrowserLauncher(
      async () => child as unknown as ChildProcess,
    );

    await expect(
      launcher.openArtifact(
        "https://pages.example/s/demo/",
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects a launcher child that already exited unsuccessfully", async () => {
    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null;
    };
    child.exitCode = 1;
    const launcher = new DefaultBrowserLauncher(
      async () => child as unknown as ChildProcess,
    );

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

  it("maps a Linux launcher child error before handoff to OS integration failure", async () => {
    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null;
    };
    child.exitCode = null;
    const launcher = new DefaultBrowserLauncher(
      async () => {
        setTimeout(() => child.emit("error", new Error("launcher failed")), 0);
        return child as unknown as ChildProcess;
      },
      { linuxLaunchHandoffMs: 100, platform: "linux" },
    );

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

  it("accepts a zero launcher exit without waiting for a browser lifecycle", async () => {
    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null;
    };
    child.exitCode = null;
    const launcher = new DefaultBrowserLauncher(async () => {
      setTimeout(() => {
        child.exitCode = 0;
        child.emit("close", 0);
      }, 0);
      return child as unknown as ChildProcess;
    });

    await expect(
      launcher.openArtifact(
        "https://pages.example/s/demo/",
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
  });

  it.each(["darwin", "win32"] as const)(
    "accepts a late zero launcher exit on %s",
    async (platform) => {
      vi.useFakeTimers();
      const child = new EventEmitter() as EventEmitter & {
        exitCode: number | null;
      };
      child.exitCode = null;
      const launcher = new DefaultBrowserLauncher(
        async () => {
          setTimeout(() => {
            child.exitCode = 0;
            child.emit("close", 0);
          }, 300);
          return child as unknown as ChildProcess;
        },
        { launchTimeoutMs: 500, platform },
      );
      const result = launcher.openArtifact(
        "https://pages.example/s/demo/",
        new AbortController().signal,
      );

      await vi.advanceTimersByTimeAsync(300);
      await expect(result).resolves.toBeUndefined();
    },
  );

  it.each(["linux", "freebsd"] as const)(
    "accepts a running %s launcher after handoff without killing it",
    async (platform) => {
      const child = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { stdio: "ignore" },
      );
      const launcher = new DefaultBrowserLauncher(async () => child, {
        launchTimeoutMs: 500,
        linuxLaunchHandoffMs: 20,
        platform,
      });

      try {
        await expect(
          launcher.openArtifact(
            "https://pages.example/s/demo/",
            new AbortController().signal,
          ),
        ).resolves.toBeUndefined();
        expect(child.killed).toBe(false);
        expect(child.listenerCount("error")).toBe(0);
        expect(child.listenerCount("close")).toBe(0);
        expect(() => process.kill(child.pid ?? 0, 0)).not.toThrow();
      } finally {
        await killAndWaitForChild(child);
      }
    },
  );

  it("kills and reaps a Linux launcher when the parent aborts before handoff", async () => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore" },
    );
    const controller = new AbortController();
    const reason = new DOMException("Interrupted", "AbortError");
    const launcher = new DefaultBrowserLauncher(async () => child, {
      launchTimeoutMs: 1_000,
      linuxLaunchHandoffMs: 500,
      platform: "linux",
    });
    const result = launcher.openArtifact(
      "https://pages.example/s/demo/",
      controller.signal,
    );
    const assertion = expect(result).rejects.toBe(reason);

    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(reason);
    await assertion;
    expect(child).toMatchObject({ killed: true, signalCode: "SIGKILL" });
    expect(() => process.kill(child.pid ?? 0, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
  });

  it("times out, terminates, and reaps a hung launcher child", async () => {
    let child: ChildProcess | undefined;
    const launcher = new DefaultBrowserLauncher(
      async () => {
        child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
        return child;
      },
      { launchTimeoutMs: 50, platform: "darwin" },
    );

    await expect(
      launcher.openArtifact(
        "https://pages.example/s/demo/",
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: "BROWSER_OPEN_FAILED",
      exitCode: 8,
    });
    expect(child).toMatchObject({ killed: true, signalCode: "SIGKILL" });
    expect(() => process.kill(child?.pid ?? 0, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
  });

  it("waits for only the launcher when it leaves a browser process running", async () => {
    let browserPid: number | undefined;
    let resolveBrowserPid!: (pid: number) => void;
    const browserStarted = new Promise<number>((resolve) => {
      resolveBrowserPid = resolve;
    });
    const launcher = new DefaultBrowserLauncher(
      async () => {
        const child = spawn(
          process.execPath,
          [
            "-e",
            [
              'const { spawn } = require("node:child_process");',
              "const browser = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });",
              "browser.unref();",
              "process.stdout.write(String(browser.pid));",
            ].join(" "),
          ],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        child.stdout?.setEncoding("utf8");
        child.stdout?.once("data", (value: string) =>
          resolveBrowserPid(Number(value)),
        );
        return child;
      },
      { launchTimeoutMs: 1_000, platform: "darwin" },
    );

    try {
      await expect(
        launcher.openArtifact(
          "https://pages.example/s/demo/",
          new AbortController().signal,
        ),
      ).resolves.toBeUndefined();
      browserPid = await browserStarted;
      expect(() => process.kill(browserPid, 0)).not.toThrow();
    } finally {
      if (browserPid !== undefined) {
        process.kill(browserPid, "SIGKILL");
        await waitForProcessToExit(browserPid);
      }
    }
  });

  it("preserves cancellation while observing an ongoing launcher child", async () => {
    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null;
    };
    child.exitCode = null;
    const controller = new AbortController();
    const reason = new DOMException("Interrupted", "AbortError");
    const launcher = new DefaultBrowserLauncher(
      async () => child as unknown as ChildProcess,
      { platform: "darwin" },
    );
    const result = launcher.openArtifact(
      "https://pages.example/s/demo/",
      controller.signal,
    );

    await Promise.resolve();
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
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

async function waitForProcessToExit(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        return;
      }
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Browser fixture process ${pid} did not exit`);
}

async function killAndWaitForChild(child: ChildProcess): Promise<void> {
  const closed =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.kill("SIGKILL");
  await closed;
  await waitForProcessToExit(child.pid ?? 0);
}
