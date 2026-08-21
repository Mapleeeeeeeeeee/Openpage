import { spawn } from "node:child_process";

export class CommandError extends Error {
  constructor(command, args, result) {
    super(
      `${command} exited with ${result.code}${result.stderr === "" ? "" : `: ${result.stderr.trim()}`}`,
    );
    this.name = "CommandError";
    this.command = command;
    this.result = result;
    Object.defineProperty(this, "args", { value: args, enumerable: false });
  }
}

export async function run(command, args, options = {}) {
  let result;
  try {
    result = await capture(command, args, options);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(`Required command was not found: ${command}`);
    }
    throw error;
  }
  if (result.code !== 0 && options.allowFailure !== true) {
    throw new CommandError(command, args, result);
  }
  return result;
}

export async function capture(command, args, options = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => {
      stdout.push(chunk);
      if (options.echo === true) process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr.push(chunk);
      if (options.echo === true) process.stderr.write(chunk);
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({
        code: code ?? (signal === null ? 1 : 128),
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}
