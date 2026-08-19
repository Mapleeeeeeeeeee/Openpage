export interface CliSignalContext {
  signal: AbortSignal;
  interruptedExitCode(): 130 | 143 | null;
}

export interface DisposableCliSignalContext extends CliSignalContext {
  dispose(): void;
}

type SupportedSignal = "SIGINT" | "SIGTERM";

export interface SignalProcess {
  on(signal: SupportedSignal, listener: () => void): unknown;
  off(signal: SupportedSignal, listener: () => void): unknown;
}

export function createSignalContext(
  signalProcess: SignalProcess = process,
): DisposableCliSignalContext {
  const controller = new AbortController();
  let exitCode: 130 | 143 | null = null;

  const onSigint = (): void => {
    exitCode ??= 130;
    controller.abort(new DOMException("Interrupted", "AbortError"));
  };
  const onSigterm = (): void => {
    exitCode ??= 143;
    controller.abort(new DOMException("Terminated", "AbortError"));
  };

  signalProcess.on("SIGINT", onSigint);
  signalProcess.on("SIGTERM", onSigterm);

  return {
    signal: controller.signal,
    interruptedExitCode: () => exitCode,
    dispose() {
      signalProcess.off("SIGINT", onSigint);
      signalProcess.off("SIGTERM", onSigterm);
    },
  };
}

export function createPassiveSignalContext(
  signal: AbortSignal = new AbortController().signal,
): CliSignalContext {
  return {
    signal,
    interruptedExitCode: () => null,
  };
}
