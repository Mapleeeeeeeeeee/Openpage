import { performance } from "node:perf_hooks";

import type Database from "better-sqlite3";

import type {
  MetricsObserver,
  SqliteOperation,
} from "../observability/metrics.js";
import { systemCodeForError } from "../observability/error-classification.js";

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
  const code = systemCodeForError(error);
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}
