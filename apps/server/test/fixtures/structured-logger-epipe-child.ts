import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";

import {
  createStructuredLogger,
  emptyMeasurements,
} from "../../src/observability/structured-logger.js";

const sinkProgram = "process.stdin.pipe(process.stdout)";
const stdoutSink = spawn(process.execPath, ["--eval", sinkProgram], {
  stdio: ["pipe", "pipe", "ignore"],
});
const stderrSink = spawn(process.execPath, ["--eval", sinkProgram], {
  stdio: ["pipe", "pipe", "ignore"],
});
if (
  stdoutSink.stdin === null ||
  stdoutSink.stdout === null ||
  stderrSink.stdin === null ||
  stderrSink.stdout === null
) {
  throw new Error("Expected child output pipes");
}
stdoutSink.stdout.pipe(process.stdout, { end: false });
stderrSink.stdout.pipe(process.stderr, { end: false });
let stdoutClosed = false;
let stderrClosed = false;
let fallbackObserved = false;
let pendingFallbackLog = false;
stderrSink.stdout.on("data", () => {
  if (!pendingFallbackLog) return;
  pendingFallbackLog = false;
  fallbackObserved = true;
  process.send?.({ type: "logged" });
});
const logger = createStructuredLogger({
  stdout: stdoutSink.stdin,
  stderr: stderrSink.stdin,
});
const server = createServer((request, response) => {
  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"status":"ok"}');
    return;
  }
  response.writeHead(404);
  response.end();
});

process.on("message", (message: unknown) => {
  if (message === "close-stdout" || message === "close-both") {
    stdoutClosed = true;
    stderrClosed = message === "close-both";
    void Promise.all([
      closeSink(stdoutSink),
      ...(message === "close-both" ? [closeSink(stderrSink)] : []),
    ]).then(() => {
      stdoutSink.stdin?.emit("error", pipeClosedError());
      if (message === "close-both") {
        stderrSink.stdin?.emit("error", pipeClosedError());
      }
      process.send?.({ type: "outputs-closed" });
    });
    return;
  }
  if (message === "log") {
    const shouldWaitForFallback =
      stdoutClosed && !stderrClosed && !fallbackObserved;
    logger.write({
      level: "info",
      component: "http",
      event: "request.completed",
      diagnostic: null,
      retryable: false,
      operation: "healthProbe",
      correlationId: "11111111-1111-4111-8111-111111111111",
      requestId: "epipe-probe",
      outcome: "succeeded",
      durationMs: 1,
      errorCode: null,
      statusClass: "2xx",
      method: "GET",
      siteId: null,
      deploymentId: null,
      error: null,
      measurements: emptyMeasurements(),
    });
    if (shouldWaitForFallback) {
      pendingFallbackLog = true;
      return;
    }
    setImmediate(() => process.send?.({ type: "logged" }));
  }
});

const shutdown = (): void => {
  server.close(() => {
    void Promise.all([closeSink(stdoutSink), closeSink(stderrSink)]).then(
      () => {
        logger.dispose?.();
        process.disconnect();
        process.exitCode = 0;
      },
    );
  });
};

async function closeSink(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

function pipeClosedError(): NodeJS.ErrnoException {
  return Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP listener address");
  }
  process.send?.({ type: "ready", port: address.port });
});
