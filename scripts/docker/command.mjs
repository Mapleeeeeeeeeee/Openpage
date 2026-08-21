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
    const captureOutput = options.capture !== false;
    const tailBytes = options.diagnosticTailBytes ?? 64 * 1024;
    if (!Number.isSafeInteger(tailBytes) || tailBytes < 0)
      throw new TypeError(
        "diagnosticTailBytes must be a non-negative safe integer",
      );
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    const retain = (current, chunk) => {
      if (captureOutput) return Buffer.concat([current, chunk]);
      if (tailBytes === 0) return Buffer.alloc(0);
      if (chunk.length >= tailBytes)
        return chunk.subarray(chunk.length - tailBytes);
      const overflow = current.length + chunk.length - tailBytes;
      return Buffer.concat([
        overflow > 0 ? current.subarray(overflow) : current,
        chunk,
      ]);
    };
    child.stdout.on("data", (chunk) => {
      stdout = retain(stdout, chunk);
      if (options.echo === true) process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = retain(stderr, chunk);
      if (options.echo === true) process.stderr.write(chunk);
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({
        code: code ?? (signal === null ? 1 : 128),
        signal,
        stdout: stdout.toString("utf8"),
        stderr: stderr.toString("utf8"),
      });
    });
  });
}
