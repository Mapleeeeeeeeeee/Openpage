import { writeFile } from "node:fs/promises";

import { runCli } from "../../../apps/cli/dist/cli.js";
import { CliError } from "../../../apps/cli/dist/cli-error.js";
import { ConfigStore } from "../../../apps/cli/dist/config/config-store.js";

const payload = JSON.parse(process.env.PAGE_DRIVER_PAYLOAD ?? "{}");
let stdout = "";
let stderr = "";
const openedUrls = [];

const hooks = {};
if (payload.configFailure === "replace") {
  hooks.beforeReplace = () => {
    throw new Error("injected replace failure");
  };
}
if (payload.configFailure === "sync") {
  hooks.beforeDirectorySync = () => {
    throw new Error("injected directory sync failure");
  };
}

const realConfigStore = new ConfigStore({
  configDirectory: payload.configDirectory,
  hooks,
});
const configStore =
  payload.configFailure === "unexpected-read"
    ? {
        async read() {
          throw new Error("injected unexpected config read failure");
        },
      }
    : realConfigStore;
const browserLauncher = {
  async openArtifact(url) {
    if (payload.browserFailure === true) {
      throw new CliError(
        8,
        "BROWSER_OPEN_FAILED",
        "The operating system did not accept the browser open request.",
      );
    }
    openedUrls.push(url);
    if (payload.browserLogPath !== undefined) {
      await writeFile(payload.browserLogPath, `${url}\n`, "utf8");
    }
  },
};
const credentialProvider = {
  async getCredential() {
    if (payload.credentialFailure === "auth") {
      throw new CliError(
        5,
        "AUTHENTICATION_REQUIRED",
        "Authentication is required.",
      );
    }
    return null;
  },
};

const exitCode = await runCli(payload.argv ?? [], {
  browserLauncher,
  configStore,
  credentialProvider,
  cwd: payload.cwd,
  environment: payload.environment ?? {},
  stdout: { write: (chunk) => (stdout += chunk) },
  stderr: { write: (chunk) => (stderr += chunk) },
});

process.stdout.write(
  `${JSON.stringify({ exitCode, stdout, stderr, openedUrls })}\n`,
);
