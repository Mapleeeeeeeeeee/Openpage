import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { createSignalContext } from "./signal-context.js";

describe("signal context", () => {
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)("aborts cleanup-aware work for %s", (signal, expectedExit) => {
    const emitter = new EventEmitter();
    const context = createSignalContext(emitter);
    emitter.emit(signal);
    expect(context.signal.aborted).toBe(true);
    expect(context.interruptedExitCode()).toBe(expectedExit);
    context.dispose();
    expect(emitter.listenerCount("SIGINT")).toBe(0);
    expect(emitter.listenerCount("SIGTERM")).toBe(0);
  });

  it("keeps the first signal exit code", () => {
    const emitter = new EventEmitter();
    const context = createSignalContext(emitter);
    emitter.emit("SIGINT");
    emitter.emit("SIGTERM");
    expect(context.interruptedExitCode()).toBe(130);
    context.dispose();
  });
});
