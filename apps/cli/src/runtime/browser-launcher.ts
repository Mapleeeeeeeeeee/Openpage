import type { ChildProcess } from "node:child_process";
import path from "node:path";

import open from "open";
import { canonicalArtifactUrlSchema } from "@static-html-publishing/contracts";

import { CLI_ERROR_CODES, CliError } from "../cli-error.js";
import {
  BROWSER_LAUNCH_TIMEOUT_MS,
  runWithTimeout,
} from "../api/request-timeout.js";

export interface BrowserLauncher {
  openArtifact(artifactUrl: string, signal: AbortSignal): Promise<void>;
}

export type LauncherCompletion = "exit" | "handoff";

export type LauncherHandle = {
  child: ChildProcess;
  completion: LauncherCompletion;
};

export type OpenUrl = (url: string) => Promise<LauncherHandle | void>;

export const LAUNCHER_HANDOFF_MS = 250;

export type BrowserLauncherOptions = {
  launchTimeoutMs?: number;
  launchHandoffMs?: number;
};

export class DefaultBrowserLauncher implements BrowserLauncher {
  readonly #openUrl: OpenUrl;
  readonly #launchTimeoutMs: number;
  readonly #launchHandoffMs: number;

  constructor(
    openUrl: OpenUrl = openWithDefaultApplication,
    options: BrowserLauncherOptions = {},
  ) {
    this.#openUrl = openUrl;
    this.#launchTimeoutMs =
      options.launchTimeoutMs ?? BROWSER_LAUNCH_TIMEOUT_MS;
    this.#launchHandoffMs = options.launchHandoffMs ?? LAUNCHER_HANDOFF_MS;
  }

  async openArtifact(artifactUrl: string, signal: AbortSignal): Promise<void> {
    const parsedUrl = canonicalArtifactUrlSchema.safeParse(artifactUrl);
    if (!parsedUrl.success) {
      throw new CliError(
        CLI_ERROR_CODES.MALFORMED_RESPONSE,
        "The Management API returned a response that does not match its contract.",
        {},
        { cause: parsedUrl.error },
      );
    }
    if (signal.aborted) {
      throw signal.reason;
    }
    let acquiredLauncher: LauncherHandle | undefined;
    let releaseLateLauncher = false;
    const acquisition = Promise.resolve()
      .then(() => {
        if (releaseLateLauncher || signal.aborted) {
          return undefined;
        }
        return this.#openUrl(parsedUrl.data);
      })
      .then((launcher) => {
        if (launcher === undefined) {
          return undefined;
        }
        if (releaseLateLauncher) {
          void terminateAndReap(launcher.child).catch(() => undefined);
          return undefined;
        }
        acquiredLauncher = launcher;
        return launcher;
      });
    try {
      const startedAt = Date.now();
      const launcher = await runWithTimeout(
        signal,
        this.#launchTimeoutMs,
        async () => acquisition,
      );
      if (launcher !== undefined) {
        if (signal.aborted) {
          releaseLateLauncher = true;
          await terminateAndReap(launcher.child);
          throw signal.reason;
        }
        const elapsedMs = Date.now() - startedAt;
        const remainingMs = Math.max(1, this.#launchTimeoutMs - elapsedMs);
        await runWithTimeout(
          signal,
          remainingMs,
          async (launchSignal) => {
            if (launcher.completion === "handoff") {
              await waitForLauncherHandoff(
                launcher.child,
                launchSignal,
                this.#launchHandoffMs,
              );
              return;
            }
            await waitForLauncherExit(launcher.child, launchSignal);
          },
          { waitForOperationAfterAbort: true },
        );
      }
    } catch (error) {
      releaseLateLauncher = true;
      if (acquiredLauncher !== undefined) {
        await terminateAndReap(acquiredLauncher.child);
      }
      if (error instanceof CliError && error.code === "REQUEST_TIMEOUT") {
        throw new CliError(
          "BROWSER_OPEN_FAILED",
          "The operating system did not accept the browser open request.",
          {},
          { cause: error },
        );
      }
      if (signal.aborted) {
        throw error;
      }
      throw new CliError(
        "BROWSER_OPEN_FAILED",
        "The operating system did not accept the browser open request.",
        {},
        { cause: error },
      );
    }
  }
}

export async function openWithDefaultApplication(
  url: string,
): Promise<LauncherHandle> {
  const child = await open(url, { wait: false });
  return launcherHandleForChild(child);
}

export function launcherHandleForChild(child: ChildProcess): LauncherHandle {
  const completion = classifyLauncherCompletion(child);
  if (completion === "exit") {
    child.ref();
  }
  return { child, completion };
}

export function classifyLauncherCompletion(
  child: Pick<ChildProcess, "spawnfile">,
): LauncherCompletion {
  const executable = path.win32
    .basename(path.basename(child.spawnfile))
    .toLowerCase();
  const executableWithoutExtension = executable.endsWith(".exe")
    ? executable.slice(0, -4)
    : executable;

  if (executableWithoutExtension === "xdg-open") {
    return "handoff";
  }
  if (
    executableWithoutExtension === "open" ||
    executableWithoutExtension === "powershell" ||
    executableWithoutExtension === "pwsh"
  ) {
    return "exit";
  }
  return "handoff";
}

async function waitForLauncherHandoff(
  child: ChildProcess,
  signal: AbortSignal,
  handoffMs: number,
): Promise<void> {
  if (signal.aborted) {
    await terminateAndReap(child);
    throw signal.reason;
  }
  if (child.exitCode !== null) {
    if (child.exitCode !== 0) {
      throw new Error(`Browser launcher exited with code ${child.exitCode}`);
    }
    return;
  }

  await waitForChild(child, signal, (complete) => {
    const handoffTimer = setTimeout(() => {
      child.unref();
      complete();
    }, handoffMs);
    return () => clearTimeout(handoffTimer);
  });
}

async function waitForLauncherExit(
  child: ChildProcess,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    await terminateAndReap(child);
    throw signal.reason;
  }
  if (child.exitCode !== null) {
    if (child.exitCode !== 0) {
      throw new Error(`Browser launcher exited with code ${child.exitCode}`);
    }
    return;
  }

  await waitForChild(child, signal);
}

async function waitForChild(
  child: ChildProcess,
  signal: AbortSignal,
  registerCompletion?: (complete: () => void) => () => void,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let isSettled = false;
    let isAborting = false;
    let removeCompletion = (): void => undefined;
    const cleanup = (): void => {
      removeCompletion();
      child.off("error", onError);
      child.off("close", onClose);
      signal.removeEventListener("abort", onAbort);
    };
    const finish = (operation: () => void): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      cleanup();
      operation();
    };
    const onError = (error: Error): void =>
      finish(() => reject(isAborting ? signal.reason : error));
    const onClose = (exitCode: number | null): void => {
      if (isAborting) {
        finish(() => reject(signal.reason));
        return;
      }
      if (exitCode === 0) {
        finish(resolve);
        return;
      }
      finish(() =>
        reject(new Error(`Browser launcher exited with code ${exitCode}`)),
      );
    };
    const onAbort = (): void => {
      if (isSettled) {
        return;
      }
      isAborting = true;
      try {
        if (!child.kill("SIGKILL")) {
          finish(() => reject(signal.reason));
        }
      } catch (error: unknown) {
        if (error instanceof Error) {
          finish(() => reject(signal.reason));
          return;
        }
        throw error;
      }
    };

    child.once("error", onError);
    child.once("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
    const registeredCompletion = registerCompletion?.(() => {
      if (!isAborting) {
        finish(resolve);
      }
    });
    if (isSettled) {
      registeredCompletion?.();
      return;
    }
    removeCompletion = registeredCompletion ?? removeCompletion;

    if (signal.aborted) {
      onAbort();
      return;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      onClose(child.exitCode);
    }
  });
}

async function terminateAndReap(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolve) => {
    let isSettled = false;
    const cleanup = (): void => {
      child.off("error", onFinished);
      child.off("close", onFinished);
    };
    const onFinished = (): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      cleanup();
      resolve();
    };

    child.once("error", onFinished);
    child.once("close", onFinished);
    if (child.exitCode !== null || child.signalCode !== null) {
      onFinished();
      return;
    }
    try {
      if (!child.kill("SIGKILL")) {
        onFinished();
      }
    } catch {
      onFinished();
    }
  });
}
