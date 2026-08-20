import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  classifyLauncherCompletion,
  DefaultBrowserLauncher,
  launcherHandleForChild,
  type LauncherCompletion,
} from "./browser-launcher.js";

const ARTIFACT_URL = "https://pages.example/s/demo/";

describe("DefaultBrowserLauncher", () => {
  afterEach(() => vi.useRealTimers());

  it("reports success when an adapter accepts the URL without a child handle", async () => {
    const opened: string[] = [];
    const launcher = new DefaultBrowserLauncher(async (url) => {
      opened.push(url);
    });

    await launcher.openArtifact(ARTIFACT_URL, new AbortController().signal);

    expect(opened).toEqual([ARTIFACT_URL]);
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
    ).rejects.toMatchObject({ code: "MALFORMED_RESPONSE", exitCode: 7 });
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("maps an adapter rejection to an OS integration failure", async () => {
    const launcher = new DefaultBrowserLauncher(async () => {
      throw new Error("no application");
    });

    await expect(
      launcher.openArtifact(ARTIFACT_URL, new AbortController().signal),
    ).rejects.toMatchObject({ code: "BROWSER_OPEN_FAILED", exitCode: 8 });
  });

  it("maps a synchronous adapter failure to an OS integration failure", async () => {
    const launcher = new DefaultBrowserLauncher(() => {
      throw new Error("no application");
    });

    await expect(
      launcher.openArtifact(ARTIFACT_URL, new AbortController().signal),
    ).rejects.toMatchObject({ code: "BROWSER_OPEN_FAILED", exitCode: 8 });
  });

  it("waits for an exit-mode launcher and reports a late nonzero exit", async () => {
    vi.useFakeTimers();
    const child = fakeChild("powershell.exe");
    const launcher = new DefaultBrowserLauncher(
      async () => {
        setTimeout(() => closeFakeChild(child, 1), 300);
        return handle(child, "exit");
      },
      { launchTimeoutMs: 500 },
    );
    const result = launcher.openArtifact(
      ARTIFACT_URL,
      new AbortController().signal,
    );
    const assertion = expect(result).rejects.toMatchObject({
      code: "BROWSER_OPEN_FAILED",
      exitCode: 8,
    });

    await vi.advanceTimersByTimeAsync(300);
    await assertion;
    expect(child.listenerCount("close")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
  });

  it("accepts an exit-mode launcher only after its successful close", async () => {
    vi.useFakeTimers();
    const child = fakeChild("open");
    const launcher = new DefaultBrowserLauncher(
      async () => {
        setTimeout(() => closeFakeChild(child, 0), 300);
        return handle(child, "exit");
      },
      { launchTimeoutMs: 500 },
    );
    const result = launcher.openArtifact(
      ARTIFACT_URL,
      new AbortController().signal,
    );
    let didFinish = false;
    void result.then(() => {
      didFinish = true;
    });

    await vi.advanceTimersByTimeAsync(299);
    expect(didFinish).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeUndefined();
  });

  it("reports a handoff-mode launcher failure inside the observation window", async () => {
    vi.useFakeTimers();
    const child = fakeChild("xdg-open");
    const launcher = new DefaultBrowserLauncher(
      async () => {
        setTimeout(() => closeFakeChild(child, 1), 30);
        return handle(child, "handoff");
      },
      { launchHandoffMs: 100 },
    );
    const result = launcher.openArtifact(
      ARTIFACT_URL,
      new AbortController().signal,
    );
    const assertion = expect(result).rejects.toMatchObject({
      code: "BROWSER_OPEN_FAILED",
      exitCode: 8,
    });

    await vi.advanceTimersByTimeAsync(30);
    await assertion;
  });

  it.each(["exit", "handoff"] as const)(
    "accepts an already successful %s-mode launcher",
    async (completion) => {
      const child = fakeChild(completion === "exit" ? "open" : "xdg-open");
      child.exitCode = 0;
      const launcher = new DefaultBrowserLauncher(async () =>
        handle(child, completion),
      );

      await expect(
        launcher.openArtifact(ARTIFACT_URL, new AbortController().signal),
      ).resolves.toBeUndefined();
    },
  );

  it.each(["exit", "handoff"] as const)(
    "reports an already failed %s-mode launcher",
    async (completion) => {
      const child = fakeChild(completion === "exit" ? "open" : "xdg-open");
      child.exitCode = 1;
      const launcher = new DefaultBrowserLauncher(async () =>
        handle(child, completion),
      );

      await expect(
        launcher.openArtifact(ARTIFACT_URL, new AbortController().signal),
      ).rejects.toMatchObject({ code: "BROWSER_OPEN_FAILED", exitCode: 8 });
    },
  );

  it("reports a launcher error and removes observation listeners", async () => {
    const child = fakeChild("xdg-open");
    child.kill.mockImplementation(() => {
      setImmediate(() => closeFakeChild(child, 1));
      return true;
    });
    const launcher = new DefaultBrowserLauncher(async () => {
      setImmediate(() => child.emit("error", new Error("launcher failed")));
      return handle(child, "handoff");
    });

    await expect(
      launcher.openArtifact(ARTIFACT_URL, new AbortController().signal),
    ).rejects.toMatchObject({ code: "BROWSER_OPEN_FAILED", exitCode: 8 });
    expect(child.listenerCount("close")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
  });

  it("accepts a handoff-mode launcher still running after the observation window", async () => {
    vi.useFakeTimers();
    const child = fakeChild("xdg-open");
    const launcher = new DefaultBrowserLauncher(
      async () => handle(child, "handoff"),
      { launchHandoffMs: 100 },
    );
    const result = launcher.openArtifact(
      ARTIFACT_URL,
      new AbortController().signal,
    );

    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toBeUndefined();
    expect(child.unref).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.listenerCount("close")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
  });

  it("preserves cancellation and kills and reaps a launcher before completion", async () => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore" },
    );
    const controller = new AbortController();
    const reason = new DOMException("Interrupted", "AbortError");
    const launcher = new DefaultBrowserLauncher(
      async () => handle(child, "exit"),
      { launchTimeoutMs: 1_000 },
    );
    const result = launcher.openArtifact(ARTIFACT_URL, controller.signal);
    const assertion = expect(result).rejects.toBe(reason);

    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(reason);
    await assertion;
    expect(child).toMatchObject({ killed: true, signalCode: "SIGKILL" });
    expect(() => process.kill(child.pid ?? 0, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
    expect(child.listenerCount("close")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
  });

  it.each(["returns false", "throws"] as const)(
    "preserves cancellation when killing a launcher %s",
    async (behavior) => {
      const child = fakeChild("open");
      child.kill.mockImplementation(() => {
        if (behavior === "throws") {
          throw new Error("already closed");
        }
        return false;
      });
      const controller = new AbortController();
      const reason = new DOMException("Interrupted", "AbortError");
      const launcher = new DefaultBrowserLauncher(async () =>
        handle(child, "exit"),
      );
      const result = launcher.openArtifact(ARTIFACT_URL, controller.signal);

      await Promise.resolve();
      controller.abort(reason);

      await expect(result).rejects.toBe(reason);
      expect(child.listenerCount("close")).toBe(0);
      expect(child.listenerCount("error")).toBe(0);
    },
  );

  it("times out, terminates, and reaps an exit-mode launcher", async () => {
    let child: ChildProcess | undefined;
    const launcher = new DefaultBrowserLauncher(
      async () => {
        child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore",
        });
        return handle(child, "exit");
      },
      { launchTimeoutMs: 50 },
    );

    await expect(
      launcher.openArtifact(ARTIFACT_URL, new AbortController().signal),
    ).rejects.toMatchObject({ code: "BROWSER_OPEN_FAILED", exitCode: 8 });
    expect(child).toMatchObject({ killed: true, signalCode: "SIGKILL" });
    expect(() => process.kill(child?.pid ?? 0, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
  });

  it("waits for only an exit-mode launcher when it leaves a browser process running", async () => {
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
        return handle(child, "exit");
      },
      { launchTimeoutMs: 1_000 },
    );

    try {
      await expect(
        launcher.openArtifact(ARTIFACT_URL, new AbortController().signal),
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

  it("maps an adapter timeout to an OS integration failure", async () => {
    vi.useFakeTimers();
    const launcher = new DefaultBrowserLauncher(
      async () => new Promise(() => undefined),
    );
    const result = launcher.openArtifact(
      ARTIFACT_URL,
      new AbortController().signal,
    );
    const assertion = expect(result).rejects.toMatchObject({
      code: "BROWSER_OPEN_FAILED",
      exitCode: 8,
    });

    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });

  it("preserves cancellation while the adapter is still starting", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Interrupted", "AbortError");
    const launcher = new DefaultBrowserLauncher(
      async () => new Promise(() => undefined),
    );
    const result = launcher.openArtifact(ARTIFACT_URL, controller.signal);

    controller.abort(reason);

    await expect(result).rejects.toBe(reason);
  });

  it("does not acquire a launcher when cancellation already happened", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Interrupted", "AbortError");
    controller.abort(reason);
    const openUrl = vi.fn(async () => undefined);

    await expect(
      new DefaultBrowserLauncher(openUrl).openArtifact(
        ARTIFACT_URL,
        controller.signal,
      ),
    ).rejects.toBe(reason);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("kills and reaps a launcher handle that arrives after cancellation", async () => {
    let resolveLauncher!: (launcher: ReturnType<typeof handle>) => void;
    const pendingLauncher = new Promise<ReturnType<typeof handle>>(
      (resolve) => {
        resolveLauncher = resolve;
      },
    );
    const controller = new AbortController();
    const reason = new DOMException("Interrupted", "AbortError");
    let markAdapterStarted!: () => void;
    const adapterStarted = new Promise<void>((resolve) => {
      markAdapterStarted = resolve;
    });
    const launcher = new DefaultBrowserLauncher(async () => {
      markAdapterStarted();
      return pendingLauncher;
    });
    const result = launcher.openArtifact(ARTIFACT_URL, controller.signal);

    await adapterStarted;
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);

    const child = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60_000)"],
      { stdio: "ignore" },
    );
    resolveLauncher(handle(child, "exit"));
    await waitForChildToClose(child);

    expect(() => process.kill(child.pid ?? 0, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
    expect(child.listenerCount("close")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
  });

  it("kills and reaps a launcher when cancellation wins at handle handoff", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Interrupted", "AbortError");
    const child = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60_000)"],
      { stdio: "ignore" },
    );
    const launcher = new DefaultBrowserLauncher(async () => {
      controller.abort(reason);
      return handle(child, "exit");
    });

    await expect(
      launcher.openArtifact(ARTIFACT_URL, controller.signal),
    ).rejects.toBe(reason);
    await waitForChildToClose(child);
    expect(() => process.kill(child.pid ?? 0, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
  });

  it("waits for launcher close when cancellation races the handoff timer", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new DOMException("Interrupted", "AbortError");
    const child = fakeChild("xdg-open");
    child.kill.mockImplementation(() => {
      setTimeout(() => closeFakeChild(child, 0), 50);
      return true;
    });
    const launcher = new DefaultBrowserLauncher(
      async () => handle(child, "handoff"),
      { launchHandoffMs: 100 },
    );
    const result = launcher.openArtifact(ARTIFACT_URL, controller.signal);
    let didFinish = false;
    void result.catch(() => {
      didFinish = true;
    });

    await vi.advanceTimersByTimeAsync(99);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(1);
    expect(didFinish).toBe(false);
    await vi.advanceTimersByTimeAsync(49);
    await expect(result).rejects.toBe(reason);
    expect(child.listenerCount("close")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
  });

  it("kills and reaps a launcher handle that arrives after acquisition timeout", async () => {
    let resolveLauncher!: (launcher: ReturnType<typeof handle>) => void;
    const pendingLauncher = new Promise<ReturnType<typeof handle>>(
      (resolve) => {
        resolveLauncher = resolve;
      },
    );
    const launcher = new DefaultBrowserLauncher(async () => pendingLauncher, {
      launchTimeoutMs: 20,
    });

    await expect(
      launcher.openArtifact(ARTIFACT_URL, new AbortController().signal),
    ).rejects.toMatchObject({ code: "BROWSER_OPEN_FAILED", exitCode: 8 });

    const child = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60_000)"],
      { stdio: "ignore" },
    );
    resolveLauncher(handle(child, "exit"));
    await waitForChildToClose(child);

    expect(() => process.kill(child.pid ?? 0, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
  });
});

describe("launcher completion classification", () => {
  it.each([
    ["/usr/bin/xdg-open", "handoff"],
    ["/opt/open/bin/xdg-open", "handoff"],
    ["/usr/bin/open", "exit"],
    ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "exit"],
    ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "exit"],
    ["/usr/local/bin/custom-browser-launcher", "handoff"],
  ] as const)("classifies %s as %s", (spawnfile, expected) => {
    expect(classifyLauncherCompletion({ spawnfile })).toBe(expected);
  });

  it("waits for a WSL PowerShell launcher that fails after 300 ms", async () => {
    const fixture = await spawnLauncherShim("powershell.exe", 300, 1);
    const launcher = new DefaultBrowserLauncher(
      async () => launcherHandleForChild(fixture.child),
      { launchTimeoutMs: 1_000 },
    );

    try {
      await expect(
        launcher.openArtifact(ARTIFACT_URL, new AbortController().signal),
      ).rejects.toMatchObject({ code: "BROWSER_OPEN_FAILED", exitCode: 8 });
      expect(fixture.child.spawnfile).toBe(fixture.executablePath);
    } finally {
      await fixture.cleanup();
    }
  });

  it("treats an xdg-open launcher as handed off without killing it", async () => {
    const fixture = await spawnLauncherShim("xdg-open", 2_000, 0);
    const launcher = new DefaultBrowserLauncher(
      async () => launcherHandleForChild(fixture.child),
      { launchHandoffMs: 20 },
    );

    try {
      await expect(
        launcher.openArtifact(ARTIFACT_URL, new AbortController().signal),
      ).resolves.toBeUndefined();
      expect(fixture.child.killed).toBe(false);
      expect(fixture.child.listenerCount("close")).toBe(0);
      expect(fixture.child.listenerCount("error")).toBe(0);
      expect(() => process.kill(fixture.child.pid ?? 0, 0)).not.toThrow();
    } finally {
      await fixture.cleanup();
    }
  });

  it("uses conservative handoff semantics for an unknown launcher", async () => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore" },
    );
    const launcher = new DefaultBrowserLauncher(
      async () => launcherHandleForChild(child),
      { launchHandoffMs: 20 },
    );

    try {
      await expect(
        launcher.openArtifact(ARTIFACT_URL, new AbortController().signal),
      ).resolves.toBeUndefined();
      expect(classifyLauncherCompletion(child)).toBe("handoff");
      expect(child.killed).toBe(false);
    } finally {
      await killAndWaitForChild(child);
    }
  });

  it.each([
    ["immediate success", 0, 0, true],
    ["late failure", 300, 1, false],
  ] as const)(
    "observes a macOS open shim through %s",
    async (_case, delayMs, exitCode, succeeds) => {
      const fixture = await spawnLauncherShim("open", delayMs, exitCode);
      const launcher = new DefaultBrowserLauncher(
        async () => launcherHandleForChild(fixture.child),
        { launchTimeoutMs: 1_000 },
      );

      try {
        const result = launcher.openArtifact(
          ARTIFACT_URL,
          new AbortController().signal,
        );
        if (succeeds) {
          await expect(result).resolves.toBeUndefined();
        } else {
          await expect(result).rejects.toMatchObject({
            code: "BROWSER_OPEN_FAILED",
            exitCode: 8,
          });
        }
      } finally {
        await fixture.cleanup();
      }
    },
  );
});

type FakeChild = EventEmitter & {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  spawnfile: string;
  ref: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
};

function fakeChild(spawnfile: string): FakeChild {
  return Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    killed: false,
    spawnfile,
    ref: vi.fn(),
    unref: vi.fn(),
    kill: vi.fn(() => true),
  });
}

function closeFakeChild(child: FakeChild, exitCode: number): void {
  child.exitCode = exitCode;
  child.emit("close", exitCode);
}

function handle(
  child: ChildProcess | FakeChild,
  completion: LauncherCompletion,
): { child: ChildProcess; completion: LauncherCompletion } {
  return { child: child as unknown as ChildProcess, completion };
}

async function spawnLauncherShim(
  executableName: string,
  delayMs: number,
  exitCode: number,
): Promise<{
  child: ChildProcess;
  executablePath: string;
  cleanup(): Promise<void>;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "page-browser-launcher-"));
  const executablePath = path.join(root, executableName);
  await writeFile(
    executablePath,
    `#!/bin/sh\nsleep ${delayMs / 1_000}\nexit ${exitCode}\n`,
  );
  await chmod(executablePath, 0o700);
  const child = spawn(executablePath, [], { stdio: "ignore" });

  return {
    child,
    executablePath,
    async cleanup() {
      if (child.exitCode === null && child.signalCode === null) {
        await killAndWaitForChild(child);
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function killAndWaitForChild(child: ChildProcess): Promise<void> {
  const closed =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.kill("SIGKILL");
  await closed;
}

async function waitForChildToClose(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
}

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
