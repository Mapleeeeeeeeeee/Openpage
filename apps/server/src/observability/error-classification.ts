import type { ErrorCode } from "@static-html-publishing/contracts";

import type {
  Component,
  LogLevel,
  SafeDiagnosticCode,
} from "./structured-logger.js";

export type OperationalErrorClassification = {
  level: LogLevel;
  component: Component;
  diagnostic: SafeDiagnosticCode | null;
  retryable: boolean;
};

const NETWORK_TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

export type SystemErrorClassification = Pick<
  OperationalErrorClassification,
  "level" | "diagnostic" | "retryable"
>;

export function classifySystemError(
  error: unknown,
): SystemErrorClassification | null {
  const systemCode = systemCodeForError(error);
  if (systemCode === "SQLITE_BUSY" || systemCode === "SQLITE_LOCKED") {
    return {
      level: "warn",
      diagnostic: "SQLITE_BUSY",
      retryable: true,
    };
  }
  if (systemCode !== null && NETWORK_TIMEOUT_CODES.has(systemCode)) {
    return {
      level: "warn",
      diagnostic: "UNEXPECTED_FAILURE",
      retryable: true,
    };
  }
  return null;
}

export function systemCodeForError(error: unknown): string | null {
  return findSystemCode(error, new Set<object>());
}

function findSystemCode(error: unknown, seen: Set<object>): string | null {
  if (typeof error !== "object" || error === null || seen.has(error)) {
    return null;
  }
  seen.add(error);
  if (error instanceof Error && "code" in error) {
    const code = (error as Error & { code?: unknown }).code;
    if (
      code === "SQLITE_BUSY" ||
      code === "SQLITE_LOCKED" ||
      (typeof code === "string" && NETWORK_TIMEOUT_CODES.has(code))
    ) {
      return code;
    }
  }
  return error instanceof Error ? findSystemCode(error.cause, seen) : null;
}

export function classifyOperationalError(input: {
  statusCode: number;
  errorCode: ErrorCode | null;
  error: unknown;
  component?: Component;
}): OperationalErrorClassification {
  const systemClassification = classifySystemError(input.error);
  if (systemClassification !== null) {
    return {
      ...systemClassification,
      component:
        systemClassification.diagnostic === "SQLITE_BUSY"
          ? "database"
          : (input.component ?? "http"),
    };
  }
  if (input.statusCode === 413 || input.statusCode === 422) {
    return {
      level: "warn",
      component: input.component ?? "http",
      diagnostic: "UPLOAD_POLICY_REJECTION",
      retryable: false,
    };
  }
  if (input.statusCode >= 400 && input.statusCode < 500) {
    return {
      level: "info",
      component: input.component ?? "http",
      diagnostic: "EXPECTED_DOMAIN_REJECTION",
      retryable: false,
    };
  }
  if (
    input.statusCode === 503 &&
    input.errorCode === "AUDIT_QUERY_TEMPORARILY_UNAVAILABLE"
  ) {
    return {
      level: "info",
      component: "audit",
      diagnostic: null,
      retryable: true,
    };
  }
  if (input.statusCode === 503 && input.errorCode === "INTERNAL_ERROR") {
    return {
      level: "error",
      component: input.component ?? "http",
      diagnostic: "UNEXPECTED_FAILURE",
      retryable: false,
    };
  }
  if (input.statusCode >= 500) {
    return {
      level: "error",
      component: input.component ?? "http",
      diagnostic: "UNEXPECTED_FAILURE",
      retryable: false,
    };
  }
  return {
    level: "info",
    component: input.component ?? "http",
    diagnostic: null,
    retryable: false,
  };
}
