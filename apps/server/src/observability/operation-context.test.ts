import { describe, expect, it } from "vitest";

import {
  AsyncOperationContextStore,
  createHttpOperationContext,
  createSystemOperationContext,
} from "./operation-context.js";

describe("operation context", () => {
  it("keeps parallel and nested operations isolated", async () => {
    const store = new AsyncOperationContextStore();
    const first = createHttpOperationContext({
      operation: "createSite",
      requestId: "req-1",
    });
    const second = createSystemOperationContext("retentionSweep");
    const [firstSeen, secondSeen] = await Promise.all([
      store.run(first, async () => {
        await Promise.resolve();
        return store.require();
      }),
      store.run(second, async () => {
        await Promise.resolve();
        return store.require();
      }),
    ]);
    expect(firstSeen).toBe(first);
    expect(secondSeen).toBe(second);
    expect(first.correlationId).not.toBe(second.correlationId);
    expect(store.current()).toBeNull();
  });

  it("restores the outer context and rejects a missing required context", () => {
    const store = new AsyncOperationContextStore();
    const outer = createSystemOperationContext("outer");
    const inner = createSystemOperationContext("inner");
    store.run(outer, () => {
      store.run(inner, () => expect(store.require()).toBe(inner));
      expect(store.require()).toBe(outer);
    });
    expect(() => store.require()).toThrow("required");
  });
});
