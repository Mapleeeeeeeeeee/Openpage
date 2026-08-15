import { mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import proxy from "@fastify/http-proxy";
import staticFiles from "@fastify/static";
import fastify, { type FastifyInstance } from "fastify";
import type Database from "better-sqlite3";

import { buildArtifactServer } from "./controllers/artifact-controller.js";
import { registerSiteController } from "./controllers/site-controller.js";
import { openDatabase } from "./repositories/database.js";
import { SqliteSiteRepository } from "./repositories/site-repository.js";
import { PublishingService } from "./services/publishing-service.js";
import { FilesystemDataMutationCoordinator } from "./services/data-mutation-coordinator.js";
import { SiteQueryService } from "./services/site-query-service.js";
import { FilesystemArtifactReader } from "./storage/artifact-reader.js";
import { FilesystemArtifactStorage } from "./storage/artifact-storage.js";
import type { UploadPolicy } from "./storage/upload-policy.js";
import type { AppConfig } from "./config.js";

export type ApplicationPaths = {
  migrationsDirectory: string;
  webDistributionDirectory: string;
};

export type ApplicationResources = {
  database: Database.Database;
  repository: SqliteSiteRepository;
  storage: FilesystemArtifactStorage;
  queryService: SiteQueryService;
  publishingService: PublishingService;
  mutationCoordinator: FilesystemDataMutationCoordinator;
};

export type Application = ApplicationResources & {
  managementServer: FastifyInstance;
  artifactServer: FastifyInstance;
  start(): Promise<void>;
  close(): Promise<void>;
};

export async function createApplicationResources(
  config: AppConfig,
  paths: Pick<ApplicationPaths, "migrationsDirectory">,
): Promise<ApplicationResources> {
  await assertAtomicStorageDirectories(config.dataDirectory);
  const database = openDatabase({
    databasePath: path.join(config.dataDirectory, "db", "app.sqlite"),
    migrationsDirectory: paths.migrationsDirectory,
  });

  try {
    const repository = new SqliteSiteRepository(database);
    const storage = new FilesystemArtifactStorage({
      dataDirectory: config.dataDirectory,
      uploadPolicy: uploadPolicyFromConfig(config),
    });
    const mutationCoordinator = new FilesystemDataMutationCoordinator(
      config.dataDirectory,
    );
    await mutationCoordinator.runExclusive(async () => {
      const referencedDeployments = repository.listReferencedDeploymentKeys();
      await storage.reconcile(referencedDeployments);
    });
    const queryService = new SiteQueryService(repository, config.artifactPublicBaseUrl);
    const publishingService = new PublishingService({
      repository,
      storage,
      artifactPublicBaseUrl: config.artifactPublicBaseUrl,
      mutationCoordinator,
    });
    return {
      database,
      repository,
      storage,
      queryService,
      publishingService,
      mutationCoordinator,
    };
  } catch (error: unknown) {
    database.close();
    throw error;
  }
}

export async function createApplication(
  config: AppConfig,
  paths: ApplicationPaths,
): Promise<Application> {
  const resources = await createApplicationResources(config, paths);
  const artifactReader = new FilesystemArtifactReader(config.dataDirectory);
  const artifactServer = buildArtifactServer({
    siteQueryService: resources.queryService,
    artifactReader,
  });
  const managementServer = fastify();

  try {
    await registerSiteController(managementServer, {
      publishingService: resources.publishingService,
      queryService: resources.queryService,
      healthCheck: () => {
        resources.database.prepare("SELECT 1").get();
      },
      maxUploadBytes: config.maxUploadBytes,
      multipartStagingDirectory: managementMultipartStagingDirectory(),
    });
    await registerManagementFrontend(managementServer, config, paths);
  } catch (error: unknown) {
    await Promise.allSettled([managementServer.close(), artifactServer.close()]);
    resources.database.close();
    throw error;
  }

  let databaseClosed = false;
  const closeDatabase = (): void => {
    if (!databaseClosed) {
      resources.database.close();
      databaseClosed = true;
    }
  };

  return {
    ...resources,
    managementServer,
    artifactServer,
    async start() {
      try {
        await artifactServer.listen({ host: config.artifactHost, port: config.artifactPort });
        await managementServer.listen({
          host: config.managementHost,
          port: config.managementPort,
        });
      } catch (error: unknown) {
        await Promise.allSettled([managementServer.close(), artifactServer.close()]);
        closeDatabase();
        throw error;
      }
    },
    async close() {
      try {
        await managementServer.close();
      } finally {
        try {
          await artifactServer.close();
        } finally {
          closeDatabase();
        }
      }
    },
  };
}

export function managementMultipartStagingDirectory(): string {
  return path.join(tmpdir(), "static-html-publishing-uploads");
}

async function registerManagementFrontend(
  managementServer: FastifyInstance,
  config: AppConfig,
  paths: ApplicationPaths,
): Promise<void> {
  if (config.nodeEnvironment === "development") {
    await managementServer.register(proxy, {
      upstream: config.webDevelopmentServerUrl,
      websocket: true,
    });
    return;
  }

  await managementServer.register(staticFiles, {
    root: paths.webDistributionDirectory,
    wildcard: false,
  });
  managementServer.get("/sites/*", async (_request, reply) => reply.sendFile("index.html"));
}

function uploadPolicyFromConfig(config: AppConfig): UploadPolicy {
  return {
    maxUploadBytes: config.maxUploadBytes,
    maxExtractedBytes: config.maxExtractedBytes,
    maxFileBytes: config.maxFileBytes,
    maxArchiveEntries: config.maxArchiveEntries,
    maxPathBytes: config.maxPathBytes,
    maxPathDepth: config.maxPathDepth,
  };
}

async function assertAtomicStorageDirectories(dataDirectory: string): Promise<void> {
  const temporaryDirectory = path.join(dataDirectory, "tmp");
  const artifactsDirectory = path.join(dataDirectory, "artifacts");
  await Promise.all([
    mkdir(temporaryDirectory, { recursive: true, mode: 0o700 }),
    mkdir(artifactsDirectory, { recursive: true, mode: 0o700 }),
  ]);
  const [temporaryStats, artifactStats] = await Promise.all([
    stat(temporaryDirectory),
    stat(artifactsDirectory),
  ]);
  if (temporaryStats.dev !== artifactStats.dev) {
    throw new Error("Temporary and artifact directories must use the same filesystem");
  }
}
