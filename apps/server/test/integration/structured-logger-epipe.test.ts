import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const fixturePath = fileURLToPath(
  new URL("../fixtures/structured-logger-epipe-child.ts", import.meta.url),
);
const tsxImport = import.meta.resolve("tsx");
const fallback =
  '{"level":"error","component":"http","event":"structured_logger.failed"}\n';
const children = new Set<ChildProcess>();

afterEach(async () => {
  await Promise.all(
    [...children].map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = exitResult(child);
      child.kill("SIGKILL");
      await exited;
    }),
  );
  children.clear();
});

describe("structured logger output failure journey", () => {
  it("keeps serving after stdout closes and emits one fixed fallback", async () => {
    const child = spawnFixture();
    const stderr: Buffer[] = [];
    child.stderr!.on("data", (chunk: Buffer) => stderr.push(chunk));
    const port = await readyPort(child);

    const outputsClosed = waitForMessage(child, "outputs-closed");
    child.send("close-stdout");
    await outputsClosed;
    const firstLog = waitForMessage(child, "logged");
    child.send("log");
    await firstLog;
    const secondLog = waitForMessage(child, "logged");
    child.send("log");
    await secondLog;

    await expect(
      fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()),
    ).resolves.toEqual({ status: "ok" });
    const exited = exitResult(child);
    child.kill("SIGTERM");
    await expect(exited).resolves.toEqual({ code: 0, signal: null });
    expect(Buffer.concat(stderr).toString("utf8")).toBe(fallback);
  });

  it("keeps serving when stdout and stderr both close", async () => {
    const child = spawnFixture();
    const port = await readyPort(child);

    const outputsClosed = waitForMessage(child, "outputs-closed");
    child.send("close-both");
    await outputsClosed;
    await sendAndWaitForLog(child);
    await sendAndWaitForLog(child);

    await expect(
      fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()),
    ).resolves.toEqual({ status: "ok" });
    const exited = exitResult(child);
    child.kill("SIGTERM");
    await expect(exited).resolves.toEqual({ code: 0, signal: null });
  });
});

function spawnFixture(): ChildProcess {
  const child = spawn(process.execPath, ["--import", tsxImport, fixturePath], {
    cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

async function sendAndWaitForLog(child: ChildProcess): Promise<void> {
  const logged = waitForMessage(child, "logged");
  child.send("log");
  await logged;
}

async function readyPort(child: ChildProcess): Promise<number> {
  const message = await waitForMessage(child, "ready");
  if (!("port" in message) || typeof message.port !== "number") {
    throw new Error("Child readiness omitted its port");
  }
  return message.port;
}

async function waitForMessage(
  child: ChildProcess,
  type: string,
): Promise<Record<string, unknown>> {
  for (;;) {
    const [message] = (await once(child, "message")) as [unknown];
    if (
      typeof message === "object" &&
      message !== null &&
      "type" in message &&
      message.type === type
    ) {
      return message as Record<string, unknown>;
    }
  }
}

async function exitResult(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const [code, signal] = (await once(child, "exit")) as [
    number | null,
    NodeJS.Signals | null,
  ];
  return { code, signal };
}
