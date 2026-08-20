import { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const packageDirectory = process.env.PAGE_DRIVER_CLI_PACKAGE_DIRECTORY;
if (packageDirectory === undefined) {
  throw new Error("PAGE_DRIVER_CLI_PACKAGE_DIRECTORY is required");
}
const importInstalled = (relativePath) =>
  import(pathToFileURL(path.join(packageDirectory, relativePath)).href);
const [{ runCli }, { CliError }, { ConfigStore }, { DefaultBrowserLauncher }] =
  await Promise.all([
    importInstalled("dist/cli.js"),
    importInstalled("dist/cli-error.js"),
    importInstalled("dist/config/config-store.js"),
    importInstalled("dist/runtime/browser-launcher.js"),
  ]);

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
const injectedBrowserLauncher = {
  async openArtifact(url) {
    if (payload.browserFailure === true) {
      throw new CliError(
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
const browserLauncher =
  payload.browserProcessExitCode === undefined
    ? injectedBrowserLauncher
    : new DefaultBrowserLauncher(async () => {
        const child = new EventEmitter();
        child.exitCode = null;
        queueMicrotask(() => {
          child.exitCode = payload.browserProcessExitCode;
          child.emit("close", payload.browserProcessExitCode);
        });
        return { child, completion: "exit" };
      });
const credentialProvider = {
  async getCredential() {
    if (payload.credentialFailure === "auth") {
      throw new CliError(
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
