import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import proxy from "@fastify/http-proxy";
import staticFiles from "@fastify/static";
import fastify, { LogController, type FastifyInstance } from "fastify";
import type Database from "better-sqlite3";

import { buildArtifactServer } from "./controllers/artifact-controller.js";
import { artifactOperationForRequest } from "./controllers/artifact-controller.js";
import {
  managementOperationForRequest,
  registerSiteController,
} from "./controllers/site-controller.js";
import type { ServiceClock } from "./domain/models.js";
import { openDatabase } from "./repositories/database.js";
import { SqliteSiteRepository } from "./repositories/site-repository.js";
import { SqliteAuditRepository } from "./repositories/audit-repository.js";
import { ArtifactAccessService } from "./services/artifact-access-service.js";
import {
  PublishingService,
  type PublishingOperationObserver,
} from "./services/publishing-service.js";
import { FilesystemDataMutationCoordinator } from "./services/data-mutation-coordinator.js";
import {
  RetentionScheduler,
  type SchedulerTimer,
} from "./services/retention-scheduler.js";
import { SiteQueryService } from "./services/site-query-service.js";
import {
  SiteRetentionService,
  type RetentionLogger,
} from "./services/site-retention-service.js";
import { FilesystemArtifactReader } from "./storage/artifact-reader.js";
import { FilesystemArtifactStorage } from "./storage/artifact-storage.js";
import type { UploadPolicy } from "./storage/upload-policy.js";
import type { AppConfig } from "./config.js";
import { ApplicationStartupCancelledError } from "./application-lifecycle-error.js";
import {
  AsyncOperationContextStore,
  createSystemOperationContext,
  type OperationContextStore,
} from "./observability/operation-context.js";
import { createRequestObserver } from "./observability/request-observer.js";
import {
  createStructuredLogger,
  emptyMeasurements,
  sanitizeError,
  type StructuredLogger,
  type Component,
  type OperationalEventName,
  type SafeDiagnosticCode,
} from "./observability/structured-logger.js";
import type { ServiceLogger } from "./domain/models.js";
import { AuditAttemptObserver } from "./services/audit-attempt-observer.js";
import {
  AuditCleanupScheduler,
  type AuditCleanupTimer,
} from "./services/audit-cleanup-scheduler.js";
import { AuditQueryService } from "./services/audit-query-service.js";

export type ApplicationPaths = {
  migrationsDirectory: string;
  webDistributionDirectory: string;
};

export type ApplicationResources = {
  database: Database.Database;
  repository: SqliteSiteRepository;
  auditRepository: SqliteAuditRepository;
  auditAttemptObserver: AuditAttemptObserver;
  storage: FilesystemArtifactStorage;
  queryService: SiteQueryService;
  publishingService: PublishingService;
  retentionService: SiteRetentionService;
  mutationCoordinator: FilesystemDataMutationCoordinator;
  structuredLogger: StructuredLogger;
  operationContextStore: OperationContextStore;
};

export type Application = ApplicationResources & {
  managementServer: FastifyInstance;
  artifactServer: FastifyInstance;
  artifactAccessService: ArtifactAccessService;
  retentionScheduler: RetentionScheduler;
  auditCleanupScheduler: AuditCleanupScheduler;
  auditQueryService: AuditQueryService;
  start(): Promise<void>;
  close(): Promise<void>;
};

export type ApplicationRuntimeAdapters = {
  clock?: ServiceClock;
  retentionTimer?: SchedulerTimer;
  retentionLogger?: RetentionLogger;
  structuredLogger?: StructuredLogger;
  operationContextStore?: OperationContextStore;
  auditCleanupTimer?: AuditCleanupTimer;
  auditCleanupIntervalMilliseconds?: number;
};

const systemClock: ServiceClock = { now: () => new Date() };

export async function createApplicationResources(
  config: AppConfig,
  paths: Pick<ApplicationPaths, "migrationsDirectory">,
  adapters: Pick<
    ApplicationRuntimeAdapters,
    "clock" | "retentionLogger" | "structuredLogger" | "operationContextStore"
  > = {},
): Promise<ApplicationResources> {
  const clock = adapters.clock ?? systemClock;
  const appRoot = path.resolve(paths.migrationsDirectory, "..");
  const structuredLogger =
    adapters.structuredLogger ?? createStructuredLogger();
  const operationContextStore =
    adapters.operationContextStore ?? new AsyncOperationContextStore();
  const roots = { appRoot, dataDirectory: config.dataDirectory };
  const operationalLogger = createOperationalLegacyLogger(
    structuredLogger,
    operationContextStore,
    roots,
  );
  const retentionLogger =
    adapters.retentionLogger ?? operationalLogger.retention;
  await assertAtomicStorageDirectories(config.dataDirectory);
  const database = openDatabase({
    databasePath: path.join(config.dataDirectory, "db", "app.sqlite"),
    migrationsDirectory: paths.migrationsDirectory,
    migrationClock: () => clock.now(),
  });

  try {
    const repository = new SqliteSiteRepository(database);
    const auditRepository = new SqliteAuditRepository(database);
    const auditAttemptObserver = new AuditAttemptObserver(
      auditRepository,
      structuredLogger,
      roots,
    );
    const storage = new FilesystemArtifactStorage({
      dataDirectory: config.dataDirectory,
      uploadPolicy: uploadPolicyFromConfig(config),
    });
    const mutationCoordinator = new FilesystemDataMutationCoordinator(
      config.dataDirectory,
    );
    await operationContextStore.run(
      createSystemOperationContext("reconcileStorage"),
      async () => {
        try {
          await mutationCoordinator.runExclusive(async () => {
            const referencedDeployments =
              repository.listReferencedDeploymentKeys();
            await storage.reconcile(referencedDeployments);
          });
        } catch (error: unknown) {
          writeOperationalFailure(
            structuredLogger,
            operationContextStore,
            roots,
            {
              component: "storage",
              event: "storage.reconcile.failed",
              diagnostic: "RECONCILE_FAILED",
              retryable: true,
              error,
            },
          );
          throw error;
        }
      },
    );
    const queryService = new SiteQueryService(
      repository,
      config.artifactPublicBaseUrl,
    );
    const publishingService = new PublishingService({
      repository,
      storage,
      artifactPublicBaseUrl: config.artifactPublicBaseUrl,
      mutationCoordinator,
      clock,
      defaultSiteRetentionDays: config.defaultSiteRetentionDays,
      logger: operationalLogger.publishing,
      operationObserver: operationalLogger.publishingOperations,
      operationContextStore,
      auditAttemptObserver,
    });
    const retentionService = new SiteRetentionService({
      repository,
      storage,
      queryService,
      mutationCoordinator,
      clock,
      logger: retentionLogger,
      operationContextStore,
      auditAttemptObserver,
    });
    return {
      database,
      repository,
      auditRepository,
      auditAttemptObserver,
      storage,
      queryService,
      publishingService,
      retentionService,
      mutationCoordinator,
      structuredLogger,
      operationContextStore,
    };
  } catch (error: unknown) {
    database.close();
    throw error;
  }
}

export async function createApplication(
  config: AppConfig,
  paths: ApplicationPaths,
  adapters: ApplicationRuntimeAdapters = {},
): Promise<Application> {
  const clock = adapters.clock ?? systemClock;
  const retentionLogger = adapters.retentionLogger;
  const resources = await createApplicationResources(config, paths, {
    clock,
    ...(retentionLogger === undefined ? {} : { retentionLogger }),
    ...(adapters.structuredLogger === undefined
      ? {}
      : { structuredLogger: adapters.structuredLogger }),
    ...(adapters.operationContextStore === undefined
      ? {}
      : { operationContextStore: adapters.operationContextStore }),
  });
  const roots = {
    appRoot: path.resolve(paths.migrationsDirectory, ".."),
    dataDirectory: config.dataDirectory,
  };
  const managementObserver = createRequestObserver({
    logger: resources.structuredLogger,
    contextStore: resources.operationContextStore,
    operationForRequest: managementOperationForRequest,
    roots,
  });
  const artifactObserver = createRequestObserver({
    logger: resources.structuredLogger,
    contextStore: resources.operationContextStore,
    operationForRequest: artifactOperationForRequest,
    roots,
  });
  const artifactReader = new FilesystemArtifactReader(config.dataDirectory);
  const artifactAccessService = new ArtifactAccessService({
    repository: resources.repository,
    artifactReader,
    clock,
  });
  const artifactServer = buildArtifactServer({
    artifactAccessService,
    requestObserver: artifactObserver,
  });
  const managementServer = fastify({
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
    routerOptions: {
      onBadUrl: (_path, _request, response) => {
        response.setHeader("X-Request-Id", randomUUID());
        response.statusCode = 400;
        response.end();
      },
    },
  });
  managementObserver.register(managementServer);
  registerManagementErrorBoundary(managementServer, managementObserver);
  const retentionScheduler = new RetentionScheduler({
    retentionService: resources.retentionService,
    intervalMilliseconds: config.retentionSweepIntervalSeconds * 1_000,
    logger:
      retentionLogger ??
      createOperationalLegacyLogger(
        resources.structuredLogger,
        resources.operationContextStore,
        roots,
      ).retention,
    operationContextStore: resources.operationContextStore,
    ...(adapters.retentionTimer === undefined
      ? {}
      : { timer: adapters.retentionTimer }),
  });
  const auditCleanupScheduler = new AuditCleanupScheduler({
    repository: resources.auditRepository,
    retentionDays: config.auditRetentionDays,
    clock: () => clock.now().getTime(),
    ...(adapters.auditCleanupTimer === undefined
      ? {}
      : { timer: adapters.auditCleanupTimer }),
    ...(adapters.auditCleanupIntervalMilliseconds === undefined
      ? {}
      : { intervalMilliseconds: adapters.auditCleanupIntervalMilliseconds }),
    logger: {
      completed(deletedCount) {
        const context =
          resources.operationContextStore.current() ??
          createSystemOperationContext("audit.cleanup");
        resources.structuredLogger.write({
          level: "info",
          component: "audit",
          event: "audit.cleanup.completed",
          diagnostic: null,
          retryable: false,
          operation: context.operation,
          correlationId: context.correlationId,
          requestId: context.requestId,
          outcome: "succeeded",
          durationMs: null,
          errorCode: null,
          statusClass: null,
          method: null,
          siteId: null,
          deploymentId: null,
          error: null,
          measurements: { ...emptyMeasurements(), deletedCount },
        });
      },
      failed(error) {
        writeOperationalFailure(
          resources.structuredLogger,
          resources.operationContextStore,
          roots,
          {
            component: "audit",
            event: "audit.cleanup.failed",
            diagnostic: "CLEANUP_FAILED",
            retryable: true,
            error,
          },
        );
      },
    },
  });
  const auditQueryService = new AuditQueryService(
    resources.auditRepository,
    auditCleanupScheduler,
    () => clock.now().getTime(),
  );

  try {
    await registerSiteController(managementServer, {
      publishingService: resources.publishingService,
      queryService: resources.queryService,
      retentionService: resources.retentionService,
      healthCheck: () => {
        resources.database.prepare("SELECT 1").get();
      },
      maxUploadBytes: config.maxUploadBytes,
      multipartStagingDirectory: managementMultipartStagingDirectory(),
      requestObserver: managementObserver,
      auditAttemptObserver: resources.auditAttemptObserver,
      auditQueryService,
    });
    await registerManagementFrontend(managementServer, config, paths);
  } catch (error: unknown) {
    await retentionScheduler.stop();
    await auditCleanupScheduler.stop();
    await Promise.allSettled([
      managementServer.close(),
      artifactServer.close(),
    ]);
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

  let startPromise: Promise<void> | null = null;
  let closePromise: Promise<void> | null = null;
  let hasStarted = false;
  let isClosed = false;

  const closeListenersAndDatabase = async (): Promise<void> => {
    const closeResults = await Promise.allSettled([
      managementServer.close(),
      artifactServer.close(),
    ]);
    closeDatabase();
    const failedClose = closeResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failedClose !== undefined) {
      throw failedClose.reason;
    }
  };

  const start = async (): Promise<void> => {
    if (isClosed) {
      throw new Error("Cannot start a closed application");
    }
    if (hasStarted) {
      return;
    }
    if (startPromise !== null) {
      return await startPromise;
    }

    const pendingStart = (async () => {
      try {
        await auditCleanupScheduler.start();
        await retentionScheduler.start();
        if (isClosed) {
          throw new ApplicationStartupCancelledError();
        }
        await artifactServer.listen({
          host: config.artifactHost,
          port: config.artifactPort,
        });
        await managementServer.listen({
          host: config.managementHost,
          port: config.managementPort,
        });
        hasStarted = true;
      } catch (error: unknown) {
        await retentionScheduler.stop();
        await auditCleanupScheduler.stop();
        await closeListenersAndDatabase().catch(() => undefined);
        isClosed = true;
        throw error;
      }
    })();
    startPromise = pendingStart;
    try {
      await pendingStart;
    } finally {
      if (startPromise === pendingStart) {
        startPromise = null;
      }
    }
  };

  const close = async (): Promise<void> => {
    if (closePromise !== null) {
      return await closePromise;
    }

    const pendingClose = (async () => {
      isClosed = true;
      if (startPromise !== null) {
        await startPromise.catch(() => undefined);
      }
      await retentionScheduler.stop();
      await auditCleanupScheduler.stop();
      await closeListenersAndDatabase();
    })();
    closePromise = pendingClose;
    return await pendingClose;
  };

  return {
    ...resources,
    managementServer,
    artifactServer,
    artifactAccessService,
    retentionScheduler,
    auditCleanupScheduler,
    auditQueryService,
    start,
    close,
  };
}

export function managementMultipartStagingDirectory(): string {
  return path.join(tmpdir(), "static-html-publishing-uploads");
}

function registerManagementErrorBoundary(
  managementServer: FastifyInstance,
  requestObserver: ReturnType<typeof createRequestObserver>,
): void {
  managementServer.setErrorHandler(async (error: unknown, request, reply) => {
    requestObserver.noteError(request, {
      error,
      errorCode: "INTERNAL_ERROR",
      statusCode: 500,
    });
    await reply.code(500).send({ error: "Internal Server Error" });
  });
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
  managementServer.get("/sites/*", async (_request, reply) =>
    reply.sendFile("index.html"),
  );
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

async function assertAtomicStorageDirectories(
  dataDirectory: string,
): Promise<void> {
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
    throw new Error(
      "Temporary and artifact directories must use the same filesystem",
    );
  }
}

function createOperationalLegacyLogger(
  logger: StructuredLogger,
  contextStore: OperationContextStore,
  roots: { appRoot: string; dataDirectory: string },
): {
  publishing: ServiceLogger;
  publishingOperations: PublishingOperationObserver;
  retention: RetentionLogger;
} {
  return {
    publishing: {
      warn(_message, error) {
        writeOperationalFailure(logger, contextStore, roots, {
          component: "storage",
          event: "storage.cleanup.failed",
          diagnostic: "CLEANUP_FAILED",
          retryable: true,
          error,
        });
      },
    },
    publishingOperations: {
      deploymentPublishFailed(input) {
        writeOperationalFailure(logger, contextStore, roots, {
          component: "publishing",
          event: "deployment.publish.failed",
          diagnostic: "FILESYSTEM_OPERATION_FAILED",
          retryable: false,
          error: input.error,
          siteId: input.siteId,
          deploymentId: input.deploymentId,
        });
      },
    },
    retention: {
      warn(context) {
        writeOperationalFailure(logger, contextStore, roots, {
          component: "storage",
          event: "storage.cleanup.failed",
          diagnostic: "CLEANUP_FAILED",
          retryable: true,
          error: context.err,
        });
      },
      error(context) {
        writeOperationalFailure(logger, contextStore, roots, {
          component: "scheduler",
          event: "scheduler.run.failed",
          diagnostic: "UNEXPECTED_FAILURE",
          retryable: true,
          error: context.err,
        });
      },
    },
  };
}

function writeOperationalFailure(
  logger: StructuredLogger,
  contextStore: OperationContextStore,
  roots: { appRoot: string; dataDirectory: string },
  input: {
    component: Component;
    event: OperationalEventName;
    diagnostic: SafeDiagnosticCode;
    retryable: boolean;
    error: unknown;
    siteId?: string;
    deploymentId?: string;
  },
): void {
  const context =
    contextStore.current() ?? createSystemOperationContext(input.event);
  logger.write({
    level: "error",
    component: input.component,
    event: input.event,
    diagnostic: input.diagnostic,
    retryable: input.retryable,
    operation: context.operation,
    correlationId: context.correlationId,
    requestId: context.requestId,
    outcome: "failed",
    durationMs: null,
    errorCode: "INTERNAL_ERROR",
    statusClass: null,
    method: null,
    siteId: input.siteId ?? null,
    deploymentId: input.deploymentId ?? null,
    error: sanitizeError(input.error, roots),
    measurements: emptyMeasurements(),
  });
}
