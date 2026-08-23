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
import { ObservedArtifactStorage } from "./storage/observed-artifact-storage.js";
import {
  NOOP_STORAGE_RESOURCE_OBSERVER,
  type StorageResourceObserver,
} from "./storage/storage-resource-observer.js";
import type { UploadPolicy } from "./storage/upload-policy.js";
import type { AppConfig } from "./config.js";
import {
  ApplicationLifecycleError,
  ApplicationStartupCancelledError,
  ApplicationStartupPhaseError,
} from "./application-lifecycle-error.js";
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
  type StartupComponent,
} from "./observability/structured-logger.js";
import type { ServiceLogger } from "./domain/models.js";
import {
  AuditAttemptObserver,
  StructuredAuditWriteObserver,
} from "./services/audit-attempt-observer.js";
import {
  AuditCleanupScheduler,
  type AuditCleanupTimer,
} from "./services/audit-cleanup-scheduler.js";
import { AuditQueryService } from "./services/audit-query-service.js";
import {
  ApplicationMetrics,
  NOOP_METRICS,
  type MetricsObserver,
} from "./observability/metrics.js";
import {
  ProcessSampler,
  type ProcessSamplerAdapters,
} from "./observability/process-sampler.js";
import {
  MetricsServer,
  MetricsServerClosedError,
} from "./observability/metrics-server.js";

export type ApplicationPaths = {
  migrationsDirectory: string;
  webDistributionDirectory: string;
};

export type ApplicationResources = {
  database: Database.Database;
  repository: SqliteSiteRepository;
  auditRepository: SqliteAuditRepository;
  auditAttemptObserver: AuditAttemptObserver;
  storage: ObservedArtifactStorage;
  queryService: SiteQueryService;
  publishingService: PublishingService;
  retentionService: SiteRetentionService;
  mutationCoordinator: FilesystemDataMutationCoordinator;
  structuredLogger: StructuredLogger;
  operationContextStore: OperationContextStore;
  metrics: MetricsObserver;
};

export type Application = ApplicationResources & {
  managementServer: FastifyInstance;
  artifactServer: FastifyInstance;
  artifactAccessService: ArtifactAccessService;
  retentionScheduler: RetentionScheduler;
  auditCleanupScheduler: AuditCleanupScheduler;
  auditQueryService: AuditQueryService;
  applicationMetrics: ApplicationMetrics | null;
  metricsServer: MetricsServer | null;
  processSampler: ProcessSampler | null;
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
  metrics?: MetricsObserver;
  processSamplerAdapters?: ProcessSamplerAdapters;
  storageResourceObserver?: StorageResourceObserver;
};

const systemClock: ServiceClock = { now: () => new Date() };

export async function createApplicationResources(
  config: AppConfig,
  paths: Pick<ApplicationPaths, "migrationsDirectory">,
  adapters: Pick<
    ApplicationRuntimeAdapters,
    | "clock"
    | "retentionLogger"
    | "structuredLogger"
    | "operationContextStore"
    | "metrics"
    | "storageResourceObserver"
  > = {},
): Promise<ApplicationResources> {
  const clock = adapters.clock ?? systemClock;
  const ownsStructuredLogger = adapters.structuredLogger === undefined;
  const appRoot = path.resolve(paths.migrationsDirectory, "..");
  const structuredLogger =
    adapters.structuredLogger ?? createStructuredLogger();
  const operationContextStore =
    adapters.operationContextStore ?? new AsyncOperationContextStore();
  const metrics = adapters.metrics ?? NOOP_METRICS;
  const roots = { appRoot, dataDirectory: config.dataDirectory };
  const operationalLogger = createOperationalLegacyLogger(
    structuredLogger,
    operationContextStore,
    roots,
  );
  const retentionLogger =
    adapters.retentionLogger ?? operationalLogger.retention;
  let database: Database.Database;
  try {
    await assertAtomicStorageDirectories(config.dataDirectory);
    database = await runStartupPhase("database", () =>
      openDatabase({
        databasePath: path.join(config.dataDirectory, "db", "app.sqlite"),
        migrationsDirectory: paths.migrationsDirectory,
        migrationClock: () => clock.now(),
      }),
    );
  } catch (error: unknown) {
    if (ownsStructuredLogger) structuredLogger.dispose?.();
    throw error;
  }

  try {
    const auditWriteObserver = new StructuredAuditWriteObserver(
      structuredLogger,
      roots,
    );
    const auditRepository = new SqliteAuditRepository(
      database,
      metrics,
      auditWriteObserver,
    );
    const repository = new SqliteSiteRepository(
      database,
      metrics,
      auditRepository,
    );
    const auditAttemptObserver = new AuditAttemptObserver(auditRepository);
    const storage = new ObservedArtifactStorage(
      new FilesystemArtifactStorage({
        dataDirectory: config.dataDirectory,
        uploadPolicy: uploadPolicyFromConfig(config),
        resourceObserver:
          adapters.storageResourceObserver ?? NOOP_STORAGE_RESOURCE_OBSERVER,
      }),
      metrics,
    );
    const mutationCoordinator = new FilesystemDataMutationCoordinator(
      config.dataDirectory,
      metrics,
    );
    await operationContextStore.run(
      createSystemOperationContext("reconcileStorage"),
      async () => {
        try {
          await mutationCoordinator.runExclusive(async () => {
            const referencedDeployments =
              repository.listReferencedDeploymentKeys();
            await storage.reconcile(referencedDeployments);
          }, "reconcileStorage");
        } catch (error: unknown) {
          metrics.cleanupFailed("storage", "reconcile");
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
      defaultRetentionPolicy: config.defaultSiteRetentionPolicy,
      logger: operationalLogger.publishing,
      operationObserver: operationalLogger.publishingOperations,
      operationContextStore,
      metrics,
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
      metrics,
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
      metrics,
    };
  } catch (error: unknown) {
    database.close();
    if (ownsStructuredLogger) structuredLogger.dispose?.();
    throw error;
  }
}

export async function createApplication(
  config: AppConfig,
  paths: ApplicationPaths,
  adapters: ApplicationRuntimeAdapters = {},
): Promise<Application> {
  const clock = adapters.clock ?? systemClock;
  const ownsStructuredLogger = adapters.structuredLogger === undefined;
  const structuredLogger =
    adapters.structuredLogger ?? createStructuredLogger();
  const applicationMetrics = config.metricsEnabled
    ? new ApplicationMetrics()
    : null;
  const metrics = applicationMetrics ?? adapters.metrics ?? NOOP_METRICS;
  const retentionLogger = adapters.retentionLogger;
  let resources: ApplicationResources;
  try {
    resources = await createApplicationResources(config, paths, {
      clock,
      ...(retentionLogger === undefined ? {} : { retentionLogger }),
      structuredLogger,
      ...(adapters.operationContextStore === undefined
        ? {}
        : { operationContextStore: adapters.operationContextStore }),
      metrics,
      ...(adapters.storageResourceObserver === undefined
        ? {}
        : { storageResourceObserver: adapters.storageResourceObserver }),
    });
  } catch (error: unknown) {
    if (ownsStructuredLogger) structuredLogger.dispose?.();
    throw error;
  }
  const roots = {
    appRoot: path.resolve(paths.migrationsDirectory, ".."),
    dataDirectory: config.dataDirectory,
  };
  const managementObserver = createRequestObserver({
    logger: resources.structuredLogger,
    contextStore: resources.operationContextStore,
    operationForRequest: managementOperationForRequest,
    roots,
    plane: "management",
    metrics,
  });
  const artifactObserver = createRequestObserver({
    logger: resources.structuredLogger,
    contextStore: resources.operationContextStore,
    operationForRequest: artifactOperationForRequest,
    roots,
    plane: "artifact",
    metrics,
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
      onBadUrl: (_path, request, response) => {
        managementObserver.observeBadUrl(request, response);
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
    metrics,
    epochMilliseconds: () => clock.now().getTime(),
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
    metrics,
  });
  const auditQueryService = new AuditQueryService(
    resources.auditRepository,
    auditCleanupScheduler,
    () => clock.now().getTime(),
  );
  const processSampler =
    applicationMetrics === null
      ? null
      : new ProcessSampler(applicationMetrics, {
          ...(adapters.processSamplerAdapters === undefined
            ? {}
            : { adapters: adapters.processSamplerAdapters }),
        });
  const metricsServer =
    applicationMetrics === null
      ? null
      : new MetricsServer(applicationMetrics.registry, {
          host: config.metricsHost,
          port: config.metricsPort,
        });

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
    const cleanupErrors: unknown[] = [];
    for (const cleanup of [
      () => managementServer.close(),
      () => artifactServer.close(),
      () => retentionScheduler.stop(),
      () => auditCleanupScheduler.stop(),
      () => processSampler?.stop(),
      () => metricsServer?.close(),
      () => resources.database.close(),
      () => {
        if (ownsStructuredLogger) resources.structuredLogger.dispose?.();
      },
    ]) {
      try {
        await cleanup();
      } catch (cleanupError: unknown) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new ApplicationLifecycleError(
        "startup-cleanup",
        error,
        cleanupErrors,
      );
    }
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
  let closeRequested = false;

  const collectAsync = async (
    errors: unknown[],
    operations: ReadonlyArray<() => void | Promise<void>>,
  ): Promise<void> => {
    for (const operation of operations) {
      try {
        await operation();
      } catch (error: unknown) {
        errors.push(error);
      }
    }
  };
  const initiateCleanup = (
    operation: () => void | Promise<void>,
  ): Promise<unknown | null> => {
    try {
      return Promise.resolve(operation()).then(
        () => null,
        (error: unknown) => error,
      );
    } catch (error: unknown) {
      return Promise.resolve(error);
    }
  };

  const cleanupAfterStartupFailure = async (): Promise<unknown[]> => {
    const errors: unknown[] = [];
    await collectAsync(errors, [
      () => processSampler?.stop(),
      () => metricsServer?.close(),
      () => managementServer.close(),
      () => artifactServer.close(),
      () => retentionScheduler.stop(),
      () => auditCleanupScheduler.stop(),
      () => closeDatabase(),
      () => {
        if (ownsStructuredLogger) resources.structuredLogger.dispose?.();
      },
    ]);
    return errors;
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
      const assertStartupActive = (): void => {
        if (isClosed) throw new ApplicationStartupCancelledError();
      };
      try {
        await runStartupPhase("audit", () => auditCleanupScheduler.start());
        assertStartupActive();
        await runStartupPhase("retention", () => retentionScheduler.start());
        assertStartupActive();
        await runStartupPhase("artifact", () =>
          artifactServer.listen({
            host: config.artifactHost,
            port: config.artifactPort,
          }),
        );
        assertStartupActive();
        await runStartupPhase("http", () =>
          managementServer.listen({
            host: config.managementHost,
            port: config.managementPort,
          }),
        );
        assertStartupActive();
        await runStartupPhase("metrics", () => metricsServer?.start());
        assertStartupActive();
        await runStartupPhase("metrics", () => processSampler?.start());
        assertStartupActive();
        hasStarted = true;
      } catch (error: unknown) {
        const primary =
          closeRequested && isCloseDrivenStartupError(error)
            ? error instanceof ApplicationStartupCancelledError
              ? error
              : new ApplicationStartupCancelledError({
                  cause: unwrapStartupPhaseError(error),
                })
            : error;
        if (closeRequested) {
          const lateListenerErrors: unknown[] = [];
          if (managementServer.server.listening) {
            await collectAsync(lateListenerErrors, [
              () => closeRawListener(managementServer),
            ]);
          }
          if (artifactServer.server.listening) {
            await collectAsync(lateListenerErrors, [
              () => closeRawListener(artifactServer),
            ]);
          }
          if (lateListenerErrors.length > 0) {
            throw new ApplicationLifecycleError(
              "startup-cleanup",
              primary,
              lateListenerErrors,
            );
          }
          throw primary;
        }
        const cleanupErrors = await cleanupAfterStartupFailure();
        isClosed = true;
        if (cleanupErrors.length > 0) {
          throw new ApplicationLifecycleError(
            "startup-cleanup",
            primary,
            cleanupErrors,
          );
        }
        throw primary;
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
      closeRequested = true;
      isClosed = true;
      const managementClose = initiateCleanup(() => managementServer.close());
      const artifactClose = initiateCleanup(() => artifactServer.close());
      const metricsClose = initiateCleanup(() => metricsServer?.close());
      if (startPromise !== null) {
        await startPromise.catch(() => undefined);
      }
      const errors: unknown[] = [];
      const listenerErrors = await Promise.all([
        managementClose,
        artifactClose,
      ]);
      for (const error of listenerErrors)
        if (error !== null) errors.push(error);
      await collectAsync(errors, [
        () => retentionScheduler.stop(),
        () => auditCleanupScheduler.stop(),
        () => processSampler?.stop(),
      ]);
      const metricsError = await metricsClose;
      if (metricsError !== null) errors.push(metricsError);
      await collectAsync(errors, [
        () => closeDatabase(),
        () => {
          if (ownsStructuredLogger) resources.structuredLogger.dispose?.();
        },
      ]);
      if (errors.length > 0) {
        throw new ApplicationLifecycleError("shutdown", null, errors);
      }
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
    applicationMetrics,
    metricsServer,
    processSampler,
    start,
    close,
  };
}

async function closeRawListener(server: FastifyInstance): Promise<void> {
  if (!server.server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.server.close((error) =>
      error === undefined ? resolve() : reject(error),
    );
  });
}

export function isCloseDrivenStartupError(error: unknown): boolean {
  if (error instanceof ApplicationStartupPhaseError) {
    return isCloseDrivenStartupError(error.cause);
  }
  if (
    error instanceof ApplicationStartupCancelledError ||
    error instanceof MetricsServerClosedError
  ) {
    return true;
  }
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & { code?: unknown }).code ===
      "FST_ERR_REOPENED_CLOSE_SERVER"
  );
}

function unwrapStartupPhaseError(error: unknown): unknown {
  return error instanceof ApplicationStartupPhaseError ? error.cause : error;
}

async function runStartupPhase<T>(
  component: StartupComponent,
  operation: () => T | Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    if (error instanceof ApplicationStartupPhaseError) throw error;
    throw new ApplicationStartupPhaseError(component, error);
  }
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
