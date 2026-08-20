import type { ChildProcess } from "node:child_process";

import open from "open";
import { canonicalArtifactUrlSchema } from "@static-html-publishing/contracts";

import { CliError } from "../cli-error.js";
import {
  BROWSER_LAUNCH_TIMEOUT_MS,
  runWithTimeout,
} from "../api/request-timeout.js";

export interface BrowserLauncher {
  openArtifact(artifactUrl: string, signal: AbortSignal): Promise<void>;
}

export type OpenUrl = (url: string) => Promise<ChildProcess | void>;

export const LINUX_LAUNCH_HANDOFF_MS = 250;

export type BrowserLauncherOptions = {
  launchTimeoutMs?: number;
  linuxLaunchHandoffMs?: number;
  platform?: NodeJS.Platform;
};

export class DefaultBrowserLauncher implements BrowserLauncher {
  readonly #openUrl: OpenUrl;
  readonly #launchTimeoutMs: number;
  readonly #linuxLaunchHandoffMs: number;
  readonly #platform: NodeJS.Platform;

  constructor(
    openUrl: OpenUrl = async (url) => open(url, { wait: false }),
    options: BrowserLauncherOptions = {},
  ) {
    this.#openUrl = openUrl;
    this.#launchTimeoutMs =
      options.launchTimeoutMs ?? BROWSER_LAUNCH_TIMEOUT_MS;
    this.#linuxLaunchHandoffMs =
      options.linuxLaunchHandoffMs ?? LINUX_LAUNCH_HANDOFF_MS;
    this.#platform = options.platform ?? process.platform;
  }

  async openArtifact(artifactUrl: string, signal: AbortSignal): Promise<void> {
    const parsedUrl = canonicalArtifactUrlSchema.safeParse(artifactUrl);
    if (!parsedUrl.success) {
      throw new CliError(
        7,
        "MALFORMED_RESPONSE",
        "The Management API returned a response that does not match its contract.",
        {},
        { cause: parsedUrl.error },
      );
    }
    try {
      const startedAt = Date.now();
      const launcherProcess = await runWithTimeout(
        signal,
        this.#launchTimeoutMs,
        async () => this.#openUrl(parsedUrl.data),
      );
      if (launcherProcess !== undefined) {
        const elapsedMs = Date.now() - startedAt;
        const remainingMs = Math.max(1, this.#launchTimeoutMs - elapsedMs);
        await runWithTimeout(
          signal,
          remainingMs,
          async (launchSignal) => {
            if (usesAttachedLauncherSemantics(this.#platform)) {
              await waitForLauncherHandoff(
                launcherProcess,
                launchSignal,
                this.#linuxLaunchHandoffMs,
              );
              return;
            }
            await waitForLauncherExit(launcherProcess, launchSignal);
          },
          { waitForOperationAfterAbort: true },
        );
      }
    } catch (error) {
      if (error instanceof CliError && error.code === "REQUEST_TIMEOUT") {
        throw new CliError(
          8,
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
        8,
        "BROWSER_OPEN_FAILED",
        "The operating system did not accept the browser open request.",
        {},
        { cause: error },
      );
    }
  }
}

function usesAttachedLauncherSemantics(platform: NodeJS.Platform): boolean {
  return platform === "linux" || platform === "freebsd";
}

async function waitForLauncherHandoff(
  child: ChildProcess,
  signal: AbortSignal,
  handoffMs: number,
): Promise<void> {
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
    let isAborting = false;
    let removeCompletion = (): void => undefined;
    const cleanup = (): void => {
      removeCompletion();
      child.off("error", onError);
      child.off("close", onClose);
      signal.removeEventListener("abort", onAbort);
    };
    const finish = (operation: () => void): void => {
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
    removeCompletion =
      registerCompletion?.(() => finish(resolve)) ?? removeCompletion;
  });
}
