import type { ErrorCode } from "@static-html-publishing/contracts";

export const CLI_EXIT_CODES = {
  INTERNAL: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  CONFLICT: 4,
  AUTHENTICATION: 5,
  NETWORK: 6,
  SERVER: 7,
  INTEGRATION: 8,
} as const;

export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];
type CliExitCategory = keyof typeof CLI_EXIT_CODES;

export const CLI_ERROR_CODES = {
  ARTIFACT_PREPARATION_FAILED: "ARTIFACT_PREPARATION_FAILED",
  AUTHENTICATION_REQUIRED: "AUTHENTICATION_REQUIRED",
  BROWSER_OPEN_FAILED: "BROWSER_OPEN_FAILED",
  CONFIG_INVALID: "CONFIG_INVALID",
  CONFIG_IO_ERROR: "CONFIG_IO_ERROR",
  DEPLOYMENT_VERSION_NOT_FOUND: "DEPLOYMENT_VERSION_NOT_FOUND",
  DIRECTORY_REQUIRED: "DIRECTORY_REQUIRED",
  INPUT_NOT_READABLE: "INPUT_NOT_READABLE",
  INTERRUPTED: "INTERRUPTED",
  INVALID_API_URL: "INVALID_API_URL",
  INVALID_ARTIFACT_STRUCTURE: "INVALID_ARTIFACT_STRUCTURE",
  INVALID_SITE_TARGET: "INVALID_SITE_TARGET",
  INVALID_ZIP: "INVALID_ZIP",
  MALFORMED_RESPONSE: "MALFORMED_RESPONSE",
  NETWORK_ERROR: "NETWORK_ERROR",
  REGULAR_FILE_REQUIRED: "REGULAR_FILE_REQUIRED",
  REGULAR_INPUT_REQUIRED: "REGULAR_INPUT_REQUIRED",
  REQUEST_TIMEOUT: "REQUEST_TIMEOUT",
  ROOT_INDEX_REQUIRED: "ROOT_INDEX_REQUIRED",
  SAFE_OPEN_UNAVAILABLE: "SAFE_OPEN_UNAVAILABLE",
  SOURCE_CHANGED: "SOURCE_CHANGED",
  UNSUPPORTED_ARTIFACT_TYPE: "UNSUPPORTED_ARTIFACT_TYPE",
  USAGE_ERROR: "USAGE_ERROR",
} as const;

export type LocalCliErrorCode =
  (typeof CLI_ERROR_CODES)[keyof typeof CLI_ERROR_CODES];
export type CliErrorCode = ErrorCode | LocalCliErrorCode;
export type ArtifactInputErrorCode = Extract<
  LocalCliErrorCode,
  | "ARTIFACT_PREPARATION_FAILED"
  | "DIRECTORY_REQUIRED"
  | "INPUT_NOT_READABLE"
  | "INVALID_ARTIFACT_STRUCTURE"
  | "INVALID_ZIP"
  | "REGULAR_FILE_REQUIRED"
  | "REGULAR_INPUT_REQUIRED"
  | "ROOT_INDEX_REQUIRED"
  | "SAFE_OPEN_UNAVAILABLE"
  | "SOURCE_CHANGED"
  | "UNSUPPORTED_ARTIFACT_TYPE"
>;

export type CliErrorDetails = Record<string, string | number>;

const LOCAL_ERROR_EXIT_CODES = {
  ARTIFACT_PREPARATION_FAILED: CLI_EXIT_CODES.USAGE,
  AUTHENTICATION_REQUIRED: CLI_EXIT_CODES.AUTHENTICATION,
  BROWSER_OPEN_FAILED: CLI_EXIT_CODES.INTEGRATION,
  CONFIG_INVALID: CLI_EXIT_CODES.USAGE,
  CONFIG_IO_ERROR: CLI_EXIT_CODES.USAGE,
  DEPLOYMENT_VERSION_NOT_FOUND: CLI_EXIT_CODES.SERVER,
  DIRECTORY_REQUIRED: CLI_EXIT_CODES.USAGE,
  INPUT_NOT_READABLE: CLI_EXIT_CODES.USAGE,
  INTERRUPTED: CLI_EXIT_CODES.INTERNAL,
  INVALID_API_URL: CLI_EXIT_CODES.USAGE,
  INVALID_ARTIFACT_STRUCTURE: CLI_EXIT_CODES.USAGE,
  INVALID_SITE_TARGET: CLI_EXIT_CODES.USAGE,
  INVALID_ZIP: CLI_EXIT_CODES.USAGE,
  MALFORMED_RESPONSE: CLI_EXIT_CODES.SERVER,
  NETWORK_ERROR: CLI_EXIT_CODES.NETWORK,
  REGULAR_FILE_REQUIRED: CLI_EXIT_CODES.USAGE,
  REGULAR_INPUT_REQUIRED: CLI_EXIT_CODES.USAGE,
  REQUEST_TIMEOUT: CLI_EXIT_CODES.NETWORK,
  ROOT_INDEX_REQUIRED: CLI_EXIT_CODES.USAGE,
  SAFE_OPEN_UNAVAILABLE: CLI_EXIT_CODES.USAGE,
  SOURCE_CHANGED: CLI_EXIT_CODES.USAGE,
  UNSUPPORTED_ARTIFACT_TYPE: CLI_EXIT_CODES.USAGE,
  USAGE_ERROR: CLI_EXIT_CODES.USAGE,
} as const satisfies Record<LocalCliErrorCode, CliExitCode>;

export class CliError extends Error {
  readonly code: CliErrorCode;
  readonly details: CliErrorDetails;
  readonly exitCode: CliExitCode;
  readonly requestId: string | null;

  constructor(
    code: CliErrorCode,
    message: string,
    details: CliErrorDetails = {},
    options?: ErrorOptions & {
      exitCategory?: CliExitCategory;
      requestId?: string | null;
    },
  ) {
    super(message, options);
    this.name = "CliError";
    this.exitCode =
      options?.exitCategory === undefined
        ? exitCodeForCliErrorCode(code)
        : CLI_EXIT_CODES[options.exitCategory];
    this.code = code;
    this.details = details;
    this.requestId = options?.requestId ?? null;
  }
}

export function serverCliError(
  code: ErrorCode,
  message: string,
  details: CliErrorDetails = {},
  requestId: string,
): CliError {
  return new CliError(code, message, details, { requestId });
}

export function unexpectedCliError(error: unknown): CliError {
  if (error instanceof CliError) {
    return error;
  }

  return new CliError(
    "INTERNAL_ERROR",
    "The command failed unexpectedly.",
    {},
    { cause: error, exitCategory: "INTERNAL" },
  );
}

function exitCodeForCliErrorCode(code: CliErrorCode): CliExitCode {
  if (code in LOCAL_ERROR_EXIT_CODES) {
    return LOCAL_ERROR_EXIT_CODES[code as LocalCliErrorCode];
  }
  return code === "SITE_NOT_FOUND" || code === "DEPLOYMENT_NOT_FOUND"
    ? CLI_EXIT_CODES.NOT_FOUND
    : code === "STALE_DEPLOYMENT"
      ? CLI_EXIT_CODES.CONFLICT
      : CLI_EXIT_CODES.SERVER;
}
