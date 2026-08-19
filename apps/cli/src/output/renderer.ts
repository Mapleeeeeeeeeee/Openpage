import type { CliError } from "../cli-error.js";

export type OutputMode = "human" | "json" | "quiet";

export interface WritableOutput {
  write(chunk: string): unknown;
}

export interface CommandSuccess<TData = unknown> {
  data: TData;
  humanLines: readonly string[];
  artifactUrl?: string;
}

export interface Renderer {
  renderSuccess(result: CommandSuccess): void;
  renderError(error: CliError): void;
}

export function createRenderer(
  mode: OutputMode,
  stdout: WritableOutput,
  stderr: WritableOutput,
): Renderer {
  return {
    renderSuccess(result) {
      if (mode === "json") {
        stdout.write(`${JSON.stringify({ ok: true, data: result.data })}\n`);
        return;
      }

      if (mode === "quiet") {
        if (result.artifactUrl === undefined) {
          throw new Error("Quiet output requires a canonical Artifact URL");
        }
        stdout.write(`${result.artifactUrl}\n`);
        return;
      }

      if (result.humanLines.length > 0) {
        stdout.write(`${result.humanLines.join("\n")}\n`);
      }
    },
    renderError(error) {
      if (mode === "json") {
        stdout.write(
          `${JSON.stringify({
            ok: false,
            error: {
              code: error.code,
              message: error.message,
              details: error.details,
            },
          })}\n`,
        );
        return;
      }

      stderr.write(`${error.code}: ${error.message}\n`);
    },
  };
}
