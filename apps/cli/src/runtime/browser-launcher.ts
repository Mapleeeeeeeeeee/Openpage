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

export type OpenUrl = (url: string) => Promise<unknown>;

export class DefaultBrowserLauncher implements BrowserLauncher {
  readonly #openUrl: OpenUrl;

  constructor(openUrl: OpenUrl = async (url) => open(url, { wait: false })) {
    this.#openUrl = openUrl;
  }

  async openArtifact(
    artifactUrl: string,
    signal: AbortSignal,
  ): Promise<void> {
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
      await runWithTimeout(signal, BROWSER_LAUNCH_TIMEOUT_MS, async () => {
        await this.#openUrl(parsedUrl.data);
      });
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
