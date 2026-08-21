#!/usr/bin/env node
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const json = args.includes("--json");
const command = args.filter((value) => value !== "--json");
const configDirectory =
  process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "Preferences", "openpage-nodejs")
    : path.join(os.homedir(), ".config", "openpage-nodejs");
const configFile = path.join(configDirectory, "config.json");

async function readConfig() {
  try {
    return JSON.parse(await readFile(configFile, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

async function writeConfig(config) {
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  const temporary = `${configFile}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(temporary, configFile);
}

function output(data) {
  process.stdout.write(
    json ? `${JSON.stringify({ ok: true, data })}\n` : `${data}\n`,
  );
}

if (
  command.length === 1 &&
  command[0] === "--version" &&
  process.env.OPENPAGE_FIXTURE_BLOCK_INSTALLED_VERSION &&
  process.argv[1].includes(
    `${path.sep}share${path.sep}openpage${path.sep}versions${path.sep}`,
  )
) {
  await writeFile(
    process.env.OPENPAGE_FIXTURE_BLOCK_INSTALLED_VERSION,
    "ready\n",
  );
  await new Promise(() => setInterval(() => {}, 1_000));
}

if (command.length === 1 && command[0] === "--version") output("0.0.0");
else if (command.length === 1 && command[0] === "--help")
  output("Openpage bootstrap fixture");
else if (command[0] === "config" && command[1] === "list") {
  const config = await readConfig();
  const stored = config.apiUrl ?? null;
  output({
    values: {
      "api-url": {
        stored,
        effective: stored ?? "http://localhost:3000",
        source: stored === null ? "default" : "user",
      },
    },
  });
} else if (
  command[0] === "config" &&
  command[1] === "get" &&
  command[2] === "api-url"
) {
  const config = await readConfig();
  const stored = config.apiUrl ?? null;
  output({
    key: "api-url",
    value: stored ?? "http://localhost:3000",
    source: stored === null ? "default" : "user",
  });
} else if (
  command[0] === "config" &&
  command[1] === "set" &&
  command[2] === "api-url" &&
  command[3]
) {
  const value = new URL(command[3]).toString().replace(/\/$/, "");
  if (!value.startsWith("http://") && !value.startsWith("https://"))
    throw new Error("invalid API URL");
  const config = await readConfig();
  config.apiUrl = value;
  await writeConfig(config);
  output({ key: "api-url", value });
} else if (
  command[0] === "config" &&
  command[1] === "unset" &&
  command[2] === "api-url"
) {
  const config = await readConfig();
  const removed = Object.hasOwn(config, "apiUrl");
  delete config.apiUrl;
  if (Object.keys(config).length === 0) await rm(configFile, { force: true });
  else await writeConfig(config);
  output({ removed });
} else {
  process.stderr.write("Unsupported bootstrap fixture command\n");
  process.exitCode = 2;
}
