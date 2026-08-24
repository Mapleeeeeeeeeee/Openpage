import path from "node:path";

import type {
  DeploymentResponse,
  RetentionPolicy,
  SiteDetailResponse,
  SiteSummaryResponse,
  AuditListFilter,
  AuditEvent,
} from "@static-html-publishing/contracts";

import type { CredentialProvider } from "../api/credential-provider.js";
import {
  PageApiClient,
  type FetchTransport,
  type PageApi,
} from "../api/page-api.js";
import {
  NodeArtifactPreparer,
  type ArtifactPreparer,
  type PreparedArtifact,
} from "../artifacts/index.js";
import { CLI_ERROR_CODES, CliError } from "../cli-error.js";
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
  retention?: RetentionPolicy;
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
  retention: RetentionPolicy;
}

export interface AuditListCommandInput extends RemoteCommandContext {
  filter: AuditListFilter;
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
  auditList(input: AuditListCommandInput): Promise<CommandSuccess>;
  resolveOpen(input: TargetCommandInput): Promise<OpenCommandResult>;
}

export type PageApiFactory = (context: RemoteCommandContext) => PageApi;

export type CommandHandlerDependencies = {
  artifactPreparer?: ArtifactPreparer;
  pageApiFactory?: PageApiFactory;
  fetchTransport?: FetchTransport;
};

export function createCommandHandlers(
  dependencies: CommandHandlerDependencies = {},
): CommandHandlers {
  const artifactPreparer =
    dependencies.artifactPreparer ?? new NodeArtifactPreparer();
  const pageApiFactory =
    dependencies.pageApiFactory ??
    ((context: RemoteCommandContext) =>
      new PageApiClient({
        apiUrl: context.apiUrl,
        credentialProvider: context.credentialProvider,
        signal: context.signal,
        ...(dependencies.fetchTransport === undefined
          ? {}
          : { fetchTransport: dependencies.fetchTransport }),
      }));

  const api = (context: RemoteCommandContext): PageApi =>
    pageApiFactory(context);

  return {
    async deploy(input) {
      const sourcePath = path.resolve(input.cwd, input.path);
      const prepared = await artifactPreparer.prepare(sourcePath, input.signal);
      return withPreparedArtifact(prepared, async () => {
        const pageApi = api(input);
        const site =
          input.target === undefined
            ? (
                await pageApi.createSite({
                  artifact: prepared.file,
                  ...(input.name === undefined ? {} : { name: input.name }),
                  ...(input.label === undefined ? {} : { label: input.label }),
                  ...(input.retention === undefined
                    ? {}
                    : { retention: input.retention }),
                })
              ).data
            : await deployToExisting(
                pageApi,
                { ...input, target: input.target },
                prepared.file,
              );
        const deployment = activeDeployment(site);
        return {
          data: { site, deployment },
          humanLines: [
            `Deployed version ${deployment.versionNumber}`,
            `Site: ${site.id}`,
            ...formatLifecycleLines(site),
            `URL: ${site.artifactUrl}`,
          ],
          artifactUrl: site.artifactUrl,
        };
      });
    },

    async list(input) {
      const sites = (await api(input).listSites()).data.sites;
      return { data: { sites }, humanLines: formatSiteList(sites) };
    },

    async auditList(input) {
      const page = (await api(input).listAuditEvents(input.filter)).data;
      return {
        data: page,
        jsonDocument: page,
        humanLines: formatAuditPage(
          page.events,
          page.nextCursor,
          input.filter.limit,
        ),
      };
    },

    async show(input) {
      const site = (await api(input).resolveSite(input.target)).data;
      return siteResult(site, formatSite(site));
    },

    async history(input) {
      const site = (await api(input).resolveSite(input.target)).data;
      return {
        data: {
          siteId: site.id,
          artifactUrl: site.artifactUrl,
          deployments: site.deployments,
        },
        humanLines: formatHistory(site),
      };
    },

    async rollback(input) {
      const pageApi = api(input);
      const site = (await pageApi.resolveSite(input.target)).data;
      const deployment = deploymentByVersion(site, input.version);
      const updated = (await pageApi.rollback(site.id, deployment.id)).data;
      return siteResult(updated, [
        `Rolled back ${updated.id} to version ${input.version}`,
        `URL: ${updated.artifactUrl}`,
      ]);
    },

    async retention(input) {
      const pageApi = api(input);
      const site = (await pageApi.resolveSite(input.target)).data;
      const updated = (await pageApi.updateRetention(site.id, input.retention))
        .data;
      return siteResult(updated, [
        `Retention updated for ${updated.id}`,
        `Retention: ${formatRetention(updated.retention)}`,
      ]);
    },

    async restore(input) {
      const pageApi = api(input);
      const site = (await pageApi.resolveSite(input.target)).data;
      const restored = (await pageApi.restore(site.id)).data;
      return siteResult(restored, [
        `Restored ${restored.id}`,
        `URL: ${restored.artifactUrl}`,
      ]);
    },

    async delete(input) {
      const pageApi = api(input);
      const site = (await pageApi.resolveSite(input.target)).data;
      await pageApi.deleteSite(site.id);
      return {
        data: { deleted: true, siteId: site.id },
        humanLines: [`Deleted ${site.id}`],
      };
    },

    async resolveOpen(input) {
      const site = (await api(input).resolveSite(input.target)).data;
      return { artifactUrl: site.artifactUrl };
    },
  };
}

function formatAuditPage(
  events: readonly AuditEvent[],
  nextCursor: string | null,
  limit: number,
): string[] {
  const lines = [
    "TIME                     ACTION                       OUTCOME    ACTOR       RESOURCE",
  ];
  for (const event of events) {
    lines.push(
      `${new Date(event.occurredAt).toISOString().padEnd(24)} ${event.action.padEnd(28)} ${event.outcome.padEnd(10)} ${event.actor.type.padEnd(11)} ${event.resourceId ?? "-"}`,
    );
  }
  if (events.length === 0) lines.push("No audit events.");
  if (nextCursor !== null) {
    lines.push(`Next: page audit list --cursor ${nextCursor} --limit ${limit}`);
  }
  return lines;
}

async function deployToExisting(
  pageApi: PageApi,
  input: DeployCommandInput & { target: SiteTarget },
  artifact: File,
): Promise<SiteDetailResponse> {
  const site = (await pageApi.resolveSite(input.target)).data;
  return (
    await pageApi.createDeployment(site.id, {
      artifact,
      expectedActiveDeploymentId: site.activeDeploymentId,
      ...(input.label === undefined ? {} : { label: input.label }),
      force: input.force,
    })
  ).data;
}

async function withPreparedArtifact<T>(
  prepared: PreparedArtifact,
  operation: () => Promise<T>,
): Promise<T> {
  let operationError: unknown;
  try {
    return await operation();
  } catch (error: unknown) {
    operationError = error;
    throw error;
  } finally {
    try {
      await prepared.dispose();
    } catch (disposeError: unknown) {
      if (operationError === undefined) {
        throw disposeError;
      }
    }
  }
}

function activeDeployment(site: SiteDetailResponse): DeploymentResponse {
  const matches = site.deployments.filter(
    (deployment) => deployment.id === site.activeDeploymentId,
  );
  if (matches.length !== 1 || matches[0] === undefined) {
    throw malformedSite(
      site.id,
      "The active deployment is missing or duplicated.",
    );
  }
  return matches[0];
}

function deploymentByVersion(
  site: SiteDetailResponse,
  version: number,
): DeploymentResponse {
  const matches = site.deployments.filter(
    (deployment) => deployment.versionNumber === version,
  );
  if (matches.length === 0) {
    throw new CliError(
      "DEPLOYMENT_VERSION_NOT_FOUND",
      `Version ${version} does not exist for Site ${site.id}.`,
      { siteId: site.id, version },
    );
  }
  if (matches.length !== 1 || matches[0] === undefined) {
    throw malformedSite(site.id, `Version ${version} is duplicated.`);
  }
  return matches[0];
}

function malformedSite(siteId: string, reason: string): CliError {
  return new CliError(
    CLI_ERROR_CODES.MALFORMED_RESPONSE,
    "The Management API returned a response that does not match its contract.",
    { siteId, reason },
  );
}

function siteResult(
  site: SiteDetailResponse,
  humanLines: readonly string[],
): CommandSuccess {
  return { data: { site, deployment: null }, humanLines };
}

function formatSiteList(sites: readonly SiteSummaryResponse[]): string[] {
  if (sites.length === 0) {
    return ["No Sites found."];
  }
  return [
    "SITE ID\tNAME\tSTATUS\tUPDATED\tURL",
    ...sites.map(
      (site) =>
        `${site.id}\t${terminalSafeText(site.name)}\t${site.lifecycle.status}\t${site.updatedAt}\t${site.artifactUrl}`,
    ),
  ];
}

function formatSite(site: SiteDetailResponse): string[] {
  return [
    `Site: ${site.id}`,
    `Name: ${terminalSafeText(site.name)}`,
    `Status: ${site.lifecycle.status}`,
    `Active version: ${activeDeployment(site).versionNumber}`,
    ...formatLifecycleLines(site),
    `URL: ${site.artifactUrl}`,
  ];
}

/**
 * Renders the retention policy plus whichever deadline the lifecycle carries.
 *
 * Permanent Sites contribute a single `Retention:` line. Finite Sites add
 * `Expires:`, and expired Sites add `Purge after:`, so the deadline that
 * decides whether `page restore` still works is visible without a second
 * command.
 */
function formatLifecycleLines(site: SiteDetailResponse): string[] {
  const retentionLine = `Retention: ${formatRetention(site.retention)}`;
  if (site.lifecycle.status === "expired") {
    return [
      retentionLine,
      `Expired: ${site.lifecycle.expiredAt}`,
      `Purge after: ${site.lifecycle.purgeAfter}`,
    ];
  }
  return site.lifecycle.expiresAt === null
    ? [retentionLine]
    : [retentionLine, `Expires: ${site.lifecycle.expiresAt}`];
}

function formatHistory(site: SiteDetailResponse): string[] {
  return [
    `History for ${site.id}`,
    "VERSION\tLABEL\tCREATED\tACTIVE",
    ...site.deployments.map(
      (deployment) =>
        `${deployment.versionNumber}\t${terminalSafeText(deployment.label)}\t${deployment.createdAt}\t${deployment.isActive ? "yes" : "no"}`,
    ),
  ];
}

function terminalSafeText(value: string): string {
  return value.replace(/\p{Cc}/gu, "�");
}

function formatRetention(retention: RetentionPolicy): string {
  return retention.mode === "forever" ? "forever" : `${retention.days} days`;
}
