import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export type ActorContext =
  { type: "anonymous"; id: null } | { type: "system"; id: null };

export type OperationContext = {
  operation: string;
  correlationId: string;
  requestId: string | null;
  actor: ActorContext;
};

export interface OperationContextStore {
  run<T>(context: OperationContext, work: () => T): T;
  require(): OperationContext;
  current(): OperationContext | null;
}

export class AsyncOperationContextStore implements OperationContextStore {
  readonly #storage = new AsyncLocalStorage<OperationContext>();

  run<T>(context: OperationContext, work: () => T): T {
    return this.#storage.run(context, work);
  }

  require(): OperationContext {
    const context = this.current();
    if (context === null) {
      throw new Error("An operation context is required");
    }
    return context;
  }

  current(): OperationContext | null {
    return this.#storage.getStore() ?? null;
  }
}

export function createHttpOperationContext(input: {
  operation: string;
  requestId: string;
}): OperationContext {
  return {
    operation: input.operation,
    correlationId: randomUUID(),
    requestId: input.requestId,
    actor: { type: "anonymous", id: null },
  };
}

export function createSystemOperationContext(
  operation: string,
): OperationContext {
  return {
    operation,
    correlationId: randomUUID(),
    requestId: null,
    actor: { type: "system", id: null },
  };
}
