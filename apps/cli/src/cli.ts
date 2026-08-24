import { Command, CommanderError } from "commander";
import {
  MAX_SITE_RETENTION_DAYS,
  MIN_SITE_RETENTION_DAYS,
} from "@static-html-publishing/contracts";

import {
  AnonymousCredentialProvider,
  type CredentialProvider,
} from "./api/credential-provider.js";
import { CliError, unexpectedCliError } from "./cli-error.js";
import { CLI_VERSION } from "./package-metadata.js";
import {
  type CommandHandlers,
  createCommandHandlers,
  type RemoteCommandContext,
} from "./commands/command-handlers.js";
import type { FetchTransport } from "./api/page-api.js";
import type { ArtifactPreparer } from "./artifacts/index.js";
import {
  API_URL_ENVIRONMENT_VARIABLE,
  resolveApiUrl,
} from "./config/api-url.js";
import { ConfigStore } from "./config/config-store.js";
import {
  createRenderer,
  type CommandSuccess,
  type OutputMode,
  type WritableOutput,
} from "./output/renderer.js";
import {
  DefaultBrowserLauncher,
  type BrowserLauncher,
} from "./runtime/browser-launcher.js";
import {
  createPassiveSignalContext,
  type CliSignalContext,
} from "./runtime/signal-context.js";
import { parseSiteTarget } from "./targets/site-target.js";
import {
  parseAuditListOptions,
  type AuditListCommandOptions,
} from "./commands/audit-options.js";

interface GlobalOptions {
  apiUrl?: string;
  json?: boolean;
  quiet?: boolean;
}

interface DeployOptions {
  name?: string;
  label?: string;
  days?: string;
  forever?: boolean;
  to?: string;
  force?: boolean;
}

interface RetentionOptions {
  days?: string;
  forever?: boolean;
}

export interface RunCliDependencies {
  handlers?: CommandHandlers;
  configStore?: ConfigStore;
  browserLauncher?: BrowserLauncher;
  credentialProvider?: CredentialProvider;
  stdout?: WritableOutput;
  stderr?: WritableOutput;
  cwd?: string;
  environment?: NodeJS.ProcessEnv;
  signalContext?: CliSignalContext;
  artifactPreparer?: ArtifactPreparer;
  fetchTransport?: FetchTransport;
  now?: () => number;
}

export async function runCli(
  rawArgv: readonly string[],
  dependencies: RunCliDependencies = {},
): Promise<number> {
  const stdout = dependencies.stdout ?? process.stdout;
  const stderr = dependencies.stderr ?? process.stderr;
  const preparse = preparseGlobalOptions(rawArgv);
  const renderer = createRenderer(preparse.outputMode, stdout, stderr);

  if (preparse.error !== null) {
    renderer.renderError(preparse.error);
    return preparse.error.exitCode;
  }

  const handlers =
    dependencies.handlers ??
    createCommandHandlers({
      ...(dependencies.artifactPreparer === undefined
        ? {}
        : { artifactPreparer: dependencies.artifactPreparer }),
      ...(dependencies.fetchTransport === undefined
        ? {}
        : { fetchTransport: dependencies.fetchTransport }),
    });
  const configStore = dependencies.configStore ?? new ConfigStore();
  const browserLauncher =
    dependencies.browserLauncher ?? new DefaultBrowserLauncher();
  const credentialProvider =
    dependencies.credentialProvider ?? new AnonymousCredentialProvider();
  const environment = dependencies.environment ?? process.env;
  const cwd = dependencies.cwd ?? process.cwd();
  const signalContext =
    dependencies.signalContext ?? createPassiveSignalContext();
  let commandResult: CommandSuccess | null = null;
  let helpCommandHandled = false;

  const program = new Command()
    .name("page")
    .description("Deploy and manage static HTML Pages")
    .version(CLI_VERSION)
    .option("--api-url <url>", "Management API origin")
    .option("--json", "write one machine-readable JSON document")
    .option("--quiet", "write only the canonical Artifact URL")
    .addHelpCommand(false)
    .allowExcessArguments(false)
    .exitOverride()
    .configureOutput({
      writeOut: (text) => stdout.write(text),
      writeErr: () => undefined,
    });

  const commonContext = async (
    options: GlobalOptions,
  ): Promise<RemoteCommandContext> => {
    const hasHigherPrecedenceValue =
      options.apiUrl !== undefined ||
      Object.hasOwn(environment, API_URL_ENVIRONMENT_VARIABLE);
    const storedConfig = hasHigherPrecedenceValue
      ? null
      : await configStore.read();
    const resolved = resolveApiUrl({
      ...(options.apiUrl === undefined ? {} : { commandValue: options.apiUrl }),
      environment,
      userValue: storedConfig?.apiUrl ?? null,
    });
    return {
      apiUrl: resolved.value,
      credentialProvider,
      signal: signalContext.signal,
    };
  };

  program
    .command("deploy")
    .description("deploy HTML, ZIP, or a directory")
    .argument("<path>", "HTML file, ZIP, or directory with a root index.html")
    .option("--name <name>", "human-readable Site name shown by `page list`")
    .option("--label <label>", "label recorded on this deployment version")
    .option(
      "--days <days>",
      `expire the Site after N days of inactivity (${MIN_SITE_RETENTION_DAYS}-${MAX_SITE_RETENTION_DAYS})`,
    )
    .option(
      "--forever",
      "keep the Site until it is deleted, ignoring any finite server default",
    )
    .option(
      "--to <url-or-uuid>",
      "publish the next version of an existing Site instead of creating one",
    )
    .option(
      "--force",
      "replace a newer active deployment after a stale deployment conflict",
    )
    .action(async (artifactPath: string, options: DeployOptions, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateOutputMode(globalOptions, true);
      validateDeployOptions(options);
      const retention = parseRetentionOptions(options, false);
      const context = await commonContext(globalOptions);
      commandResult = await handlers.deploy({
        ...context,
        cwd,
        path: artifactPath,
        ...(options.name === undefined ? {} : { name: options.name }),
        ...(options.label === undefined ? {} : { label: options.label }),
        ...(retention === undefined ? {} : { retention }),
        ...(options.to === undefined
          ? {}
          : { target: parseSiteTarget(options.to) }),
        force: options.force === true,
      });
    });

  program
    .command("list")
    .description("list Sites")
    .action(async (_options, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateOutputMode(globalOptions, false);
      commandResult = await handlers.list(await commonContext(globalOptions));
    });

  const audit = program.command("audit").description("inspect audit history");
  audit
    .command("list")
    .description("list one page of audit events")
    .option(
      "--since <duration>",
      "only events newer than this age, written as 30s, 15m, 12h, 7d, or 2w",
    )
    .option(
      "--action <action>",
      "filter by action: site.created, deployment.published, deployment.rolled_back, retention.changed, site.restored, site.expired, site.purged, site.deleted",
    )
    .option("--resource <site-id>", "filter by Site UUID")
    .option(
      "--outcome <outcome>",
      "filter by outcome: succeeded, rejected, or failed",
    )
    .option("--limit <count>", "events per page, 1 through 500 (default 100)")
    .option(
      "--cursor <cursor>",
      "continue a previous page; cannot be combined with filters",
    )
    .action(async (options: AuditListCommandOptions, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateOutputMode(globalOptions, false);
      commandResult = await handlers.auditList({
        ...(await commonContext(globalOptions)),
        filter: parseAuditListOptions(
          options,
          (dependencies.now ?? Date.now)(),
        ),
      });
    });

  program
    .command("show")
    .description("show a Site")
    .argument(
      "<url-or-uuid>",
      "Artifact URL or Site UUID; `page list` shows both",
    )
    .action(async (target: string, _options, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateOutputMode(globalOptions, false);
      commandResult = await handlers.show({
        ...(await commonContext(globalOptions)),
        target: parseSiteTarget(target),
      });
    });

  program
    .command("history")
    .description("show deployment history")
    .argument(
      "<url-or-uuid>",
      "Artifact URL or Site UUID; `page list` shows both",
    )
    .action(async (target: string, _options, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateOutputMode(globalOptions, false);
      commandResult = await handlers.history({
        ...(await commonContext(globalOptions)),
        target: parseSiteTarget(target),
      });
    });

  program
    .command("rollback")
    .description("activate an existing deployment version")
    .argument(
      "<url-or-uuid>",
      "Artifact URL or Site UUID; `page list` shows both",
    )
    .argument(
      "<version>",
      "version number to activate; `page history` lists them",
    )
    .action(async (target: string, version: string, _options, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateOutputMode(globalOptions, false);
      commandResult = await handlers.rollback({
        ...(await commonContext(globalOptions)),
        target: parseSiteTarget(target),
        version: parsePositiveInteger(version, "version"),
      });
    });

  program
    .command("retention")
    .description("change Site retention")
    .argument(
      "<url-or-uuid>",
      "Artifact URL or Site UUID; `page list` shows both",
    )
    .option(
      "--days <days>",
      `expire the Site after N days of inactivity (${MIN_SITE_RETENTION_DAYS}-${MAX_SITE_RETENTION_DAYS})`,
    )
    .option("--forever", "keep the Site until it is deleted")
    .action(async (target: string, options: RetentionOptions, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateOutputMode(globalOptions, false);
      const retention = parseRetentionOptions(options, true);
      commandResult = await handlers.retention({
        ...(await commonContext(globalOptions)),
        target: parseSiteTarget(target),
        retention,
      });
    });

  program
    .command("restore")
    .description("restore an expired Site")
    .argument(
      "<url-or-uuid>",
      "Artifact URL or Site UUID; `page list` shows both",
    )
    .action(async (target: string, _options, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateOutputMode(globalOptions, false);
      commandResult = await handlers.restore({
        ...(await commonContext(globalOptions)),
        target: parseSiteTarget(target),
      });
    });

  program
    .command("delete")
    .description("permanently delete a Site")
    .argument(
      "<url-or-uuid>",
      "Artifact URL or Site UUID; `page list` shows both",
    )
    .option("--yes", "confirm permanent deletion of the Site and every version")
    .action(async (target: string, options: { yes?: boolean }, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateOutputMode(globalOptions, false);
      if (options.yes !== true) {
        throw usageError("Delete requires --yes.");
      }
      commandResult = await handlers.delete({
        ...(await commonContext(globalOptions)),
        target: parseSiteTarget(target),
      });
    });

  program
    .command("open")
    .description("open a Site in the default browser")
    .argument(
      "<url-or-uuid>",
      "Artifact URL or Site UUID; `page list` shows both",
    )
    .action(async (target: string, _options, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateOutputMode(globalOptions, true);
      const openTarget = await handlers.resolveOpen({
        ...(await commonContext(globalOptions)),
        target: parseSiteTarget(target),
      });
      const shouldOpenBrowser = globalOptions.json !== true;
      if (shouldOpenBrowser) {
        await browserLauncher.openArtifact(
          openTarget.artifactUrl,
          signalContext.signal,
        );
      }
      commandResult = {
        data: {
          artifactUrl: openTarget.artifactUrl,
          opened: shouldOpenBrowser,
        },
        humanLines: [`Opened ${openTarget.artifactUrl}`],
        artifactUrl: openTarget.artifactUrl,
      };
    });

  addConfigCommands(program, {
    configStore,
    environment,
    setResult: (result) => {
      commandResult = result;
    },
  });

  program
    .command("help [command]")
    .description("display help for a command")
    .action((commandName: string | undefined) => {
      if (commandName === undefined) {
        program.outputHelp();
        helpCommandHandled = true;
        return;
      }

      const selectedCommand = program.commands.find(
        (command) => command.name() === commandName,
      );
      if (selectedCommand === undefined || selectedCommand.name() === "help") {
        throw usageError(`Unknown command: ${commandName}`);
      }
      selectedCommand.outputHelp();
      helpCommandHandled = true;
    });

  try {
    await program.parseAsync(preparse.argv, { from: "user" });
    if (commandResult === null) {
      if (helpCommandHandled) {
        return 0;
      }
      throw usageError("A command is required.");
    }
    renderer.renderSuccess(commandResult);
    return 0;
  } catch (error) {
    if (
      error instanceof CommanderError &&
      (error.code === "commander.helpDisplayed" ||
        error.code === "commander.version")
    ) {
      return 0;
    }

    const interruptedExitCode = signalContext.interruptedExitCode();
    if (interruptedExitCode !== null) {
      renderer.renderError(
        new CliError("INTERRUPTED", "The command was interrupted."),
      );
      return interruptedExitCode;
    }

    const cliError =
      error instanceof CommanderError
        ? commanderUsageError(error)
        : unexpectedCliError(error);
    renderer.renderError(cliError);
    return cliError.exitCode;
  }
}

function addConfigCommands(
  program: Command,
  dependencies: {
    configStore: ConfigStore;
    environment: NodeJS.ProcessEnv;
    setResult(result: CommandSuccess): void;
  },
): void {
  const config = program.command("config").description("manage CLI config");

  config
    .command("set")
    .description("store a config value")
    .argument("<key>", "config key; only api-url is supported")
    .argument("<value>", "Management API origin to store")
    .action(async (key: string, value: string, _options, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateConfigCommand(key, globalOptions);
      const stored = await dependencies.configStore.setApiUrl(value);
      dependencies.setResult({
        data: { key: "api-url", value: stored.apiUrl },
        humanLines: [`api-url = ${stored.apiUrl}`],
      });
    });

  config
    .command("get")
    .description("show the effective value and where it came from")
    .argument("<key>", "config key; only api-url is supported")
    .action(async (key: string, _options, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateConfigCommand(key, globalOptions);
      const stored = await dependencies.configStore.read();
      const effective = resolveApiUrl({
        environment: dependencies.environment,
        userValue: stored?.apiUrl ?? null,
      });
      dependencies.setResult({
        data: {
          key: "api-url",
          value: effective.value,
          source: effective.source,
        },
        humanLines: [`api-url = ${effective.value} (${effective.source})`],
      });
    });

  config
    .command("unset")
    .description("remove a stored config value")
    .argument("<key>", "config key; only api-url is supported")
    .action(async (key: string, _options, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateConfigCommand(key, globalOptions);
      const removed = await dependencies.configStore.unsetApiUrl();
      dependencies.setResult({
        data: { key: "api-url", removed },
        humanLines: [removed ? "api-url removed" : "api-url was not set"],
      });
    });

  config
    .command("list")
    .description("show every config value and its source")
    .action(async (_options, command) => {
      const globalOptions = command.optsWithGlobals() as GlobalOptions;
      validateConfigCommand(null, globalOptions);
      const stored = await dependencies.configStore.read();
      const effective = resolveApiUrl({
        environment: dependencies.environment,
        userValue: stored?.apiUrl ?? null,
      });
      dependencies.setResult({
        data: {
          values: {
            "api-url": {
              stored: stored?.apiUrl ?? null,
              effective: effective.value,
              source: effective.source,
            },
          },
        },
        humanLines: [`api-url = ${effective.value} (${effective.source})`],
      });
    });
}

function validateConfigCommand(
  key: string | null,
  options: GlobalOptions,
): void {
  validateOutputMode(options, false);
  if (options.apiUrl !== undefined) {
    throw usageError("Config commands do not accept --api-url.");
  }
  if (key !== null && key !== "api-url") {
    throw usageError("The only supported config key is api-url.");
  }
}

function validateDeployOptions(options: DeployOptions): void {
  if (options.to !== undefined) {
    if (
      options.name !== undefined ||
      options.days !== undefined ||
      options.forever === true
    ) {
      throw usageError(
        "--name, --days, and --forever are only valid when creating a new Site.",
      );
    }
    return;
  }

  if (options.force === true) {
    throw usageError("--force requires --to.");
  }
}

function parseRetentionOptions(
  options: RetentionOptions,
  required: true,
): { mode: "finite"; days: number } | { mode: "forever" };
function parseRetentionOptions(
  options: RetentionOptions,
  required: false,
): { mode: "finite"; days: number } | { mode: "forever" } | undefined;
function parseRetentionOptions(
  options: RetentionOptions,
  required: boolean,
): { mode: "finite"; days: number } | { mode: "forever" } | undefined {
  if (options.days !== undefined && options.forever === true) {
    throw usageError("--days and --forever are mutually exclusive.");
  }
  if (options.days !== undefined) {
    const days = parsePositiveInteger(options.days, "days");
    if (days < MIN_SITE_RETENTION_DAYS || days > MAX_SITE_RETENTION_DAYS) {
      throw usageError(
        `days must be between ${MIN_SITE_RETENTION_DAYS} and ${MAX_SITE_RETENTION_DAYS}.`,
      );
    }
    return { mode: "finite", days };
  }
  if (options.forever === true) {
    return { mode: "forever" };
  }
  if (required) {
    throw usageError("Retention requires --days or --forever.");
  }
  return undefined;
}

function parsePositiveInteger(value: string, name: string): number {
  if (!/^\d+$/u.test(value)) {
    throw usageError(`${name} must be a positive integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw usageError(`${name} must be a positive integer.`);
  }
  return parsed;
}

function validateOutputMode(
  options: GlobalOptions,
  supportsQuiet: boolean,
): void {
  if (options.json === true && options.quiet === true) {
    throw usageError("--json and --quiet are mutually exclusive.");
  }
  if (options.quiet === true && !supportsQuiet) {
    throw usageError("--quiet is only supported by deploy and open.");
  }
}

interface PreparseResult {
  argv: string[];
  outputMode: OutputMode;
  error: CliError | null;
}

const GLOBAL_BOOLEAN_OPTIONS = new Set(["--json", "--quiet"]);
const GLOBAL_VALUE_OPTIONS = new Set(["--api-url"]);
const UNIQUE_OPTIONS = new Set([
  ...GLOBAL_BOOLEAN_OPTIONS,
  ...GLOBAL_VALUE_OPTIONS,
  "--name",
  "--label",
  "--days",
  "--forever",
  "--to",
  "--force",
  "--yes",
]);

function preparseGlobalOptions(rawArgv: readonly string[]): PreparseResult {
  const counts = new Map<string, number>();
  const movedGlobalOptions: string[] = [];
  const remaining: string[] = [];
  let afterDoubleDash = false;
  let missingGlobalValue: string | null = null;

  for (let index = 0; index < rawArgv.length; index += 1) {
    const argument = rawArgv[index];
    if (argument === undefined) {
      continue;
    }
    if (argument === "--") {
      afterDoubleDash = true;
      remaining.push(argument);
      continue;
    }
    if (afterDoubleDash) {
      remaining.push(argument);
      continue;
    }

    const optionName = argument.includes("=")
      ? argument.slice(0, argument.indexOf("="))
      : argument;
    if (UNIQUE_OPTIONS.has(optionName)) {
      counts.set(optionName, (counts.get(optionName) ?? 0) + 1);
    }

    if (GLOBAL_BOOLEAN_OPTIONS.has(optionName)) {
      movedGlobalOptions.push(argument);
      continue;
    }
    if (GLOBAL_VALUE_OPTIONS.has(optionName)) {
      movedGlobalOptions.push(argument);
      if (argument.includes("=")) {
        if (argument.slice(argument.indexOf("=") + 1) === "") {
          missingGlobalValue ??= optionName;
        }
        continue;
      }

      const value = rawArgv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        missingGlobalValue ??= optionName;
        continue;
      }
      index += 1;
      movedGlobalOptions.push(value);
      continue;
    }
    remaining.push(argument);
  }

  const outputMode: OutputMode =
    (counts.get("--json") ?? 0) > 0
      ? "json"
      : (counts.get("--quiet") ?? 0) > 0
        ? "quiet"
        : "human";

  const duplicate = [...counts.entries()].find(([, count]) => count > 1);
  if (duplicate !== undefined) {
    return {
      argv: [],
      outputMode,
      error: usageError(`${duplicate[0]} may only be provided once.`),
    };
  }

  if ((counts.get("--json") ?? 0) > 0 && (counts.get("--quiet") ?? 0) > 0) {
    return {
      argv: [],
      outputMode,
      error: usageError("--json and --quiet are mutually exclusive."),
    };
  }

  if (missingGlobalValue !== null) {
    return {
      argv: [],
      outputMode,
      error: usageError(`${missingGlobalValue} requires a value.`),
    };
  }

  return {
    argv: [...movedGlobalOptions, ...remaining],
    outputMode,
    error: null,
  };
}

function usageError(message: string): CliError {
  return new CliError("USAGE_ERROR", message);
}

function commanderUsageError(error: CommanderError): CliError {
  if (error.code === "commander.help" || error.message === "(outputHelp)") {
    return usageError("A command is required.");
  }
  return usageError(error.message);
}
