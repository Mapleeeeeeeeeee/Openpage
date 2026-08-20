import { ConfigStore } from "../../dist/config/config-store.js";

const [configDirectory, operation, value] = process.argv.slice(2);
if (configDirectory === undefined || operation === undefined) {
  throw new Error("configDirectory and operation are required");
}

const shouldPause = operation.includes("paused");
const shouldFail = operation.endsWith("fail");
const shouldFailHeartbeat = operation.includes("heartbeat-fail");
const shouldPauseAfterContention = operation === "read-contended-paused";
let isPaused = false;
let hasObservedContention = false;
const store = new ConfigStore({
  configDirectory,
  ...(shouldPause || shouldPauseAfterContention
    ? {
        hooks: {
          async beforeDirectorySync() {
            isPaused = true;
            process.send?.({ type: "paused" });
            await new Promise((resolve) => process.once("message", resolve));
            isPaused = false;
            if (shouldFail) {
              throw new Error("injected durable commit failure");
            }
          },
          beforeHeartbeat() {
            if (isPaused && shouldFailHeartbeat) {
              process.send?.({ type: "heartbeat-failed" });
              throw new Error("injected heartbeat failure");
            }
          },
          afterHeartbeat() {
            if (isPaused) {
              process.send?.({ type: "heartbeat" });
            }
          },
          async afterLockContentionObserved() {
            if (!shouldPauseAfterContention || hasObservedContention) {
              return;
            }
            hasObservedContention = true;
            process.send?.({ type: "contended" });
            await new Promise((resolve) => process.once("message", resolve));
          },
        },
      }
    : {}),
});

try {
  const result =
    operation.startsWith("read")
      ? await store.read()
      : await store.setApiUrl(value ?? "");
  process.send?.({ type: "result", value: result });
} catch (error) {
  process.send?.({
    type: "error",
    code: error instanceof Error && "code" in error ? error.code : "UNKNOWN",
    message: error instanceof Error ? error.message : String(error),
  });
}
