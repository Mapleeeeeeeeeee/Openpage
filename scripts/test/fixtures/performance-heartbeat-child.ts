if (process.send === undefined) throw new Error("Heartbeat child requires IPC");

let count = 0;
const timer = setInterval(() => {
  count += 1;
  process.send?.({ type: "heartbeat", count });
}, 10);

process.on("message", (message: unknown) => {
  if (
    typeof message === "object" &&
    message !== null &&
    (message as { type?: unknown }).type === "reset"
  ) {
    count = 0;
    process.send?.({ type: "reset", count });
    return;
  }
  if (
    typeof message === "object" &&
    message !== null &&
    (message as { type?: unknown }).type === "stop"
  ) {
    clearInterval(timer);
    process.send?.({ type: "stopped", count }, () => process.exit(0));
  }
});
