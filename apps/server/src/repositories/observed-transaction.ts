import { performance } from "node:perf_hooks";

import Database from "better-sqlite3";

import type {
  MetricsObserver,
  SqliteOperation,
} from "../observability/metrics.js";

export function runObservedImmediateTransaction<T>(input: {
  database: Database.Database;
  metrics: MetricsObserver;
  operation: SqliteOperation;
  work: () => T;
}): T {
  const startedAt = performance.now();
  try {
    const result = input.database.transaction(input.work).immediate();
    input.metrics.sqliteTransactionCompleted({
      operation: input.operation,
      outcome: "succeeded",
      durationSeconds: (performance.now() - startedAt) / 1_000,
      busy: false,
    });
    return result;
  } catch (error: unknown) {
    input.metrics.sqliteTransactionCompleted({
      operation: input.operation,
      outcome: "failed",
      durationSeconds: (performance.now() - startedAt) / 1_000,
      busy: isSqliteBusyError(error),
    });
    throw error;
  }
}

export function isSqliteBusyError(error: unknown): boolean {
  return isSqliteBusyCause(error, new Set<object>());
}

function isSqliteBusyCause(error: unknown, seen: Set<object>): boolean {
  if (typeof error !== "object" || error === null || seen.has(error)) {
    return false;
  }
  seen.add(error);
  return (
    (error instanceof Database.SqliteError &&
      (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED")) ||
    (error instanceof Error && isSqliteBusyCause(error.cause, seen))
  );
}
