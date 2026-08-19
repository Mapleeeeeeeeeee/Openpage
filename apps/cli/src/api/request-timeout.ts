import { CliError } from "../cli-error.js";

export const MANAGEMENT_REQUEST_TIMEOUT_MS = 30_000;
export const ARTIFACT_UPLOAD_TIMEOUT_MS = 5 * 60_000;
export const BROWSER_LAUNCH_TIMEOUT_MS = 10_000;

export async function runWithTimeout<T>(
  parentSignal: AbortSignal,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeoutController = new AbortController();
  const timeout = setTimeout(() => timeoutController.abort(), timeoutMs);
  const signal = AbortSignal.any([parentSignal, timeoutController.signal]);
  let removeAbortListener = (): void => undefined;

  try {
    const aborted = new Promise<never>((_resolve, reject) => {
      const rejectWithAbortReason = (): void => {
        reject(signal.reason);
      };
      if (signal.aborted) {
        rejectWithAbortReason();
        return;
      }
      signal.addEventListener("abort", rejectWithAbortReason, { once: true });
      removeAbortListener = () =>
        signal.removeEventListener("abort", rejectWithAbortReason);
    });
    return await Promise.race([operation(signal), aborted]);
  } catch (error) {
    if (timeoutController.signal.aborted && !parentSignal.aborted) {
      throw new CliError(
        6,
        "REQUEST_TIMEOUT",
        `The operation did not complete within ${timeoutMs} ms.`,
        { timeoutMs },
        { cause: error },
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    removeAbortListener();
  }
}
