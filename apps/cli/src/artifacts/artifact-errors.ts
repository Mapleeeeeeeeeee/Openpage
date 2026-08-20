import { CliError, type ArtifactInputErrorCode } from "../cli-error.js";

export function artifactInputError(
  code: ArtifactInputErrorCode,
  message: string,
  inputPath: string,
  cause?: unknown,
): CliError {
  return new CliError(code, message, { path: inputPath }, { cause });
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted", "AbortError");
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}
