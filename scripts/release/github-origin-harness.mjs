#!/usr/bin/env node
import { createServer } from "node:https";
import { constants } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import {
  ASSET_NAMES,
  OWNER_IDENTITY,
  githubRepositoryFromOwnerIdentity,
} from "./distribution-contract.mjs";
import { assertStableTag } from "./verify-versions.mjs";

const HOSTS = ["api.github.com", "github.com"];
const ASSETS = new Set(ASSET_NAMES);
const MARKER = "# openpage-candidate-origin-harness";
const REPOSITORY = githubRepositoryFromOwnerIdentity(OWNER_IDENTITY);

function usage() {
  return `Usage: node github-origin-harness.mjs \\
  --assets DIR --tag vX.Y.Z --certificate FILE --key FILE --ca FILE \\
  [--hosts-file FILE] -- COMMAND [ARG ...]\n`;
}

function parseArguments(argv) {
  const separator = argv.indexOf("--");
  if (argv.includes("--help")) return { help: true };
  if (separator < 0 || separator === argv.length - 1)
    throw new Error(usage().trim());
  const values = {};
  for (let index = 0; index < separator; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (
      !new Set([
        "--assets",
        "--tag",
        "--certificate",
        "--key",
        "--ca",
        "--hosts-file",
      ]).has(flag) ||
      value === undefined ||
      Object.hasOwn(values, flag)
    ) {
      throw new Error(usage().trim());
    }
    values[flag] = value;
  }
  for (const required of [
    "--assets",
    "--tag",
    "--certificate",
    "--key",
    "--ca",
  ]) {
    if (values[required] === undefined)
      throw new Error(`${required} is required`);
  }
  assertStableTag(values["--tag"], "--tag");
  for (const flag of ["--assets", "--certificate", "--key", "--ca"]) {
    if (!path.isAbsolute(values[flag]))
      throw new Error(`${flag} must be absolute`);
  }
  const hostsFile = values["--hosts-file"] ?? "/etc/hosts";
  if (!path.isAbsolute(hostsFile))
    throw new Error("--hosts-file must be absolute");
  return {
    assets: path.normalize(values["--assets"]),
    tag: values["--tag"],
    certificate: path.normalize(values["--certificate"]),
    key: path.normalize(values["--key"]),
    ca: path.normalize(values["--ca"]),
    hostsFile: path.normalize(hostsFile),
    command: argv.slice(separator + 1),
  };
}

async function assertAssets(directory) {
  for (const asset of ASSETS)
    await access(path.join(directory, asset), constants.R_OK);
}

function requestHandler(options) {
  return async (request, response) => {
    try {
      const host = request.headers.host?.split(":", 1)[0];
      const url = new URL(request.url ?? "/", `https://${host}`);
      if (request.method !== "GET")
        return respond(response, 405, "method not allowed\n");
      if (
        host === "api.github.com" &&
        url.pathname === `/repos/${REPOSITORY}/releases/latest`
      ) {
        return respond(
          response,
          200,
          `${JSON.stringify({ tag_name: options.tag, draft: false, prerelease: false })}\n`,
          "application/json",
        );
      }
      const prefix = `/${REPOSITORY}/releases/download/${options.tag}/`;
      if (host !== "github.com" || !url.pathname.startsWith(prefix))
        return respond(response, 404, "not found\n");
      const asset = url.pathname.slice(prefix.length);
      if (!ASSETS.has(asset) || asset.includes("/"))
        return respond(response, 404, "not found\n");
      const bytes = await readFile(path.join(options.assets, asset));
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": bytes.length,
        "cache-control": "no-store",
      });
      response.end(bytes);
    } catch (error) {
      respond(
        response,
        500,
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  };
}

function respond(
  response,
  status,
  body,
  contentType = "text/plain; charset=utf-8",
) {
  response.writeHead(status, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(443, "127.0.0.1", resolve);
  });
}

async function close(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

async function runChild(command, environment) {
  const child = spawn(command[0], command.slice(1), {
    stdio: "inherit",
    env: environment,
  });
  const forward = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        resolve(signal ? 128 + (signal === "SIGINT" ? 2 : 15) : (code ?? 1)),
      );
    });
  } finally {
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }
  await assertAssets(options.assets);
  const [certificate, key, originalHosts] = await Promise.all([
    readFile(options.certificate),
    readFile(options.key),
    readFile(options.hostsFile),
  ]);
  const originalText = originalHosts.toString("utf8");
  if (originalText.includes(MARKER))
    throw new Error("hosts file already contains an Openpage harness marker");
  const suffix = originalText.endsWith("\n") ? "" : "\n";
  const mappedHosts = `${originalText}${suffix}127.0.0.1 ${HOSTS.join(" ")} ${MARKER}\n`;
  const server = createServer(
    { cert: certificate, key },
    requestHandler(options),
  );
  let hostsChanged = false;
  try {
    await listen(server);
    await writeFile(options.hostsFile, mappedHosts);
    hostsChanged = true;
    const environment = {
      ...process.env,
      NODE_EXTRA_CA_CERTS: options.ca,
      CURL_CA_BUNDLE: options.ca,
    };
    process.exitCode = await runChild(options.command, environment);
  } finally {
    if (hostsChanged) await writeFile(options.hostsFile, originalHosts);
    await close(server);
  }
}

main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
