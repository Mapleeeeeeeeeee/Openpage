export type CliExitCode = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export type CliErrorDetails = Record<string, string | number>;

export class CliError extends Error {
  readonly code: string;
  readonly details: CliErrorDetails;
  readonly exitCode: CliExitCode;

  constructor(
    exitCode: CliExitCode,
    code: string,
    message: string,
    details: CliErrorDetails = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CliError";
    this.exitCode = exitCode;
    this.code = code;
    this.details = details;
  }
}

export function unexpectedCliError(error: unknown): CliError {
  if (error instanceof CliError) {
    return error;
  }

  return new CliError(
    1,
    "INTERNAL_ERROR",
    "The command failed unexpectedly.",
    {},
    { cause: error },
  );
}
