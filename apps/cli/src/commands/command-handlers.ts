import type { CredentialProvider } from "../api/credential-provider.js";
import { CliError } from "../cli-error.js";
import type { CommandSuccess } from "../output/renderer.js";
import type { SiteTarget } from "../targets/site-target.js";

export interface RemoteCommandContext {
  apiUrl: string;
  credentialProvider: CredentialProvider;
  signal: AbortSignal;
}

export interface DeployCommandInput extends RemoteCommandContext {
  cwd: string;
  path: string;
  name?: string;
  label?: string;
  retention?: { mode: "finite"; days: number } | { mode: "forever" };
  target?: SiteTarget;
  force: boolean;
}

export interface TargetCommandInput extends RemoteCommandContext {
  target: SiteTarget;
}

export interface RollbackCommandInput extends TargetCommandInput {
  version: number;
}

export interface RetentionCommandInput extends TargetCommandInput {
  retention: { mode: "finite"; days: number } | { mode: "forever" };
}

export interface OpenCommandResult {
  artifactUrl: string;
}

export interface CommandHandlers {
  deploy(input: DeployCommandInput): Promise<CommandSuccess>;
  list(input: RemoteCommandContext): Promise<CommandSuccess>;
  show(input: TargetCommandInput): Promise<CommandSuccess>;
  history(input: TargetCommandInput): Promise<CommandSuccess>;
  rollback(input: RollbackCommandInput): Promise<CommandSuccess>;
  retention(input: RetentionCommandInput): Promise<CommandSuccess>;
  restore(input: TargetCommandInput): Promise<CommandSuccess>;
  delete(input: TargetCommandInput): Promise<CommandSuccess>;
  resolveOpen(input: TargetCommandInput): Promise<OpenCommandResult>;
}

export function createUnwiredCommandHandlers(): CommandHandlers {
  const notWired = async (): Promise<never> => {
    throw new CliError(
      7,
      "COMMAND_NOT_AVAILABLE",
      "This command is not connected to the Management API yet.",
    );
  };

  return {
    deploy: notWired,
    list: notWired,
    show: notWired,
    history: notWired,
    rollback: notWired,
    retention: notWired,
    restore: notWired,
    delete: notWired,
    resolveOpen: notWired,
  };
}
