import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  type CounterConfiguration,
  type GaugeConfiguration,
  type HistogramConfiguration,
} from "prom-client";
import {
  managementRouteContracts,
  type AuditAction,
} from "@static-html-publishing/contracts";

export const DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
] as const;
export const QUEUE_WAIT_BUCKETS = [
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

export type MetricsPlane = "management" | "artifact";
export type MetricsMethod = "GET" | "HEAD" | "POST" | "PATCH" | "DELETE";
export type MetricsStatusClass = "2xx" | "3xx" | "4xx" | "5xx";
export type MetricsOutcome = "succeeded" | "rejected" | "failed";
export type StorageOperation =
  "prepare" | "promote" | "discard" | "remove" | "reconcile";
export type MutationOperation =
  | "createSite"
  | "publishDeployment"
  | "rollbackDeployment"
  | "updateRetention"
  | "restoreSite"
  | "deleteSite"
  | "retentionSweep"
  | "reconcileStorage";
export type CleanupComponent = "storage" | "audit" | "retention";
export type CleanupOperation = "compensation" | "cleanup" | "reconcile";
type ContractManagementHttpOperation =
  (typeof managementRouteContracts)[number]["operationId"];
export type ManagementHttpOperation =
  ContractManagementHttpOperation | "managementFrontend";

const MANAGEMENT_ROUTE_OPERATION_IDS: ReadonlySet<string> = new Set(
  managementRouteContracts.map((contract) => contract.operationId),
);
export const ARTIFACT_HTTP_OPERATIONS = [
  "getRobotsPolicy",
  "redirectArtifactRoot",
  "getArtifact",
  "artifactNotFound",
] as const;
export const SQLITE_OPERATIONS = [
  "createSite",
  "publishDeployment",
  "rollbackDeployment",
  "recordArtifactAccess",
  "updateRetention",
  "restoreSite",
  "expireDueSites",
  "purgeSite",
  "deleteSite",
  "auditSnapshotStart",
  "auditSnapshotContinue",
  "auditSnapshotFinish",
  "auditLeaseExpiry",
  "auditCleanupRequest",
  "auditCleanup",
] as const;
export type ArtifactHttpOperation = (typeof ARTIFACT_HTTP_OPERATIONS)[number];
export type MetricsHttpOperation =
  ManagementHttpOperation | ArtifactHttpOperation;
export type SqliteOperation = (typeof SQLITE_OPERATIONS)[number];

export function parseManagementHttpOperation(
  value: string,
): ManagementHttpOperation {
  if (
    value === "managementFrontend" ||
    MANAGEMENT_ROUTE_OPERATION_IDS.has(value)
  ) {
    return value as ManagementHttpOperation;
  }
  throw new TypeError("Unknown management metrics operation");
}

export type HttpMetricInput = {
  plane: MetricsPlane;
  operation: MetricsHttpOperation;
  method: MetricsMethod;
};
export type HttpCompletionMetricInput = HttpMetricInput & {
  statusClass: MetricsStatusClass;
  outcome: MetricsOutcome;
  durationSeconds: number;
};

export interface MetricsObserver {
  httpStarted(input: HttpMetricInput): void;
  httpCompleted(input: HttpCompletionMetricInput): void;
  artifactCompleted(input: {
    method: "GET" | "HEAD";
    outcome: MetricsOutcome;
    durationSeconds: number;
  }): void;
  artifactBytesServed(method: "GET", bytes: number): void;
  publishCompleted(input: {
    sourceKind: "html" | "zip";
    outcome: MetricsOutcome;
    durationSeconds: number;
  }): void;
  publishUploadAccepted(sourceKind: "html" | "zip", bytes: number): void;
  mutationDepthChanged(depth: number): void;
  mutationWaited(operation: MutationOperation, seconds: number): void;
  storageCompleted(input: {
    operation: StorageOperation;
    outcome: MetricsOutcome;
    durationSeconds: number;
  }): void;
  cleanupFailed(component: CleanupComponent, operation: CleanupOperation): void;
  sqliteTransactionCompleted(input: {
    operation: SqliteOperation;
    outcome: MetricsOutcome;
    durationSeconds: number;
    busy: boolean;
  }): void;
  auditWriteCompleted(operation: AuditAction, outcome: MetricsOutcome): void;
  auditWriteFailed(input: {
    operation: AuditAction;
    outcome: "rejected" | "failed";
  }): void;
  retentionSweepCompleted(
    outcome: MetricsOutcome,
    durationSeconds: number,
  ): void;
  retentionTransition(
    operation: "expired" | "restored" | "purged",
    outcome: MetricsOutcome,
    count?: number,
  ): void;
  auditCleanupCompleted(input: {
    outcome: MetricsOutcome;
    durationSeconds: number;
    deletedCount: number;
  }): void;
  retentionRunStarted(timestampSeconds: number): void;
  retentionRunSucceeded(timestampSeconds: number): void;
  retentionRunFailed(): void;
  auditCleanupRunStarted(timestampSeconds: number): void;
  auditCleanupRunSucceeded(timestampSeconds: number): void;
  auditCleanupRunFailed(): void;
  auditCleanupPending(pending: boolean): void;
  setProcessSample(sample: ProcessMetricSample): void;
}

export type ProcessMetricSample = {
  residentMemoryBytes: number;
  heapUsedBytes: number;
  cpuUserSeconds: number;
  cpuSystemSeconds: number;
  cpuUtilization10sRatio: number;
  cpuUtilization10sAvailable: boolean;
  cpuUtilization60sRatio: number;
  cpuUtilization60sAvailable: boolean;
  eventLoopLagSeconds: number;
  eventLoopLagP95Seconds: number;
  uptimeSeconds: number;
};

export class ApplicationMetrics implements MetricsObserver {
  public readonly registry = new Registry();

  readonly #httpRequests = this.#counter({
    name: "page_http_requests_total",
    help: "Completed HTTP requests",
    labelNames: [
      "plane",
      "operation",
      "method",
      "status_class",
      "outcome",
    ] as const,
  });
  readonly #httpDuration = this.#histogram({
    name: "page_http_request_duration_seconds",
    help: "HTTP request duration in seconds",
    labelNames: [
      "plane",
      "operation",
      "method",
      "status_class",
      "outcome",
    ] as const,
    buckets: [...DURATION_BUCKETS],
  });
  readonly #httpInFlight = this.#gauge({
    name: "page_http_requests_in_flight",
    help: "Accepted HTTP requests not yet completed",
    labelNames: ["plane", "operation", "method"] as const,
  });
  readonly #artifactRequests = this.#counter({
    name: "page_artifact_requests_total",
    help: "Completed artifact requests",
    labelNames: ["method", "outcome"] as const,
  });
  readonly #artifactDuration = this.#histogram({
    name: "page_artifact_request_duration_seconds",
    help: "Artifact request duration in seconds",
    labelNames: ["method", "outcome"] as const,
    buckets: [...DURATION_BUCKETS],
  });
  readonly #artifactBytes = this.#counter({
    name: "page_artifact_bytes_served_total",
    help: "Artifact response bytes served by GET",
    labelNames: ["method"] as const,
  });
  readonly #publishOperations = this.#counter({
    name: "page_publish_operations_total",
    help: "Publish operations",
    labelNames: ["source_kind", "outcome"] as const,
  });
  readonly #publishDuration = this.#histogram({
    name: "page_publish_duration_seconds",
    help: "Publish duration in seconds",
    labelNames: ["source_kind", "outcome"] as const,
    buckets: [...DURATION_BUCKETS],
  });
  readonly #publishBytes = this.#counter({
    name: "page_publish_upload_bytes_total",
    help: "Accepted publish upload bytes",
    labelNames: ["source_kind"] as const,
  });
  readonly #mutationDepth = this.#gauge({
    name: "page_mutation_queue_depth",
    help: "Waiting and executing mutations",
  });
  readonly #mutationWait = this.#histogram({
    name: "page_mutation_wait_duration_seconds",
    help: "Mutation queue wait duration in seconds",
    labelNames: ["operation"] as const,
    buckets: [...QUEUE_WAIT_BUCKETS],
  });
  readonly #storageDuration = this.#histogram({
    name: "page_storage_operation_duration_seconds",
    help: "Storage operation duration in seconds",
    labelNames: ["operation", "outcome"] as const,
    buckets: [...DURATION_BUCKETS],
  });
  readonly #storageFailures = this.#counter({
    name: "page_storage_failures_total",
    help: "Storage operation failures",
    labelNames: ["operation"] as const,
  });
  readonly #cleanupFailures = this.#counter({
    name: "page_cleanup_failures_total",
    help: "Cleanup failures",
    labelNames: ["component", "operation"] as const,
  });
  readonly #sqliteDuration = this.#histogram({
    name: "page_sqlite_transaction_duration_seconds",
    help: "SQLite transaction duration in seconds",
    labelNames: ["operation", "outcome"] as const,
    buckets: [...DURATION_BUCKETS],
  });
  readonly #sqliteBusy = this.#counter({
    name: "page_sqlite_busy_total",
    help: "SQLite busy failures",
    labelNames: ["operation"] as const,
  });
  readonly #auditWrites = this.#counter({
    name: "page_audit_writes_total",
    help: "Audit write attempts",
    labelNames: ["operation", "outcome"] as const,
  });
  readonly #auditWriteFailures = this.#counter({
    name: "page_audit_write_failures_total",
    help: "Audit write failures",
    labelNames: ["operation", "outcome"] as const,
  });
  readonly #retentionSweepDuration = this.#histogram({
    name: "page_retention_sweep_duration_seconds",
    help: "Retention sweep duration in seconds",
    labelNames: ["outcome"] as const,
    buckets: [...DURATION_BUCKETS],
  });
  readonly #retentionTransitions = this.#counter({
    name: "page_retention_site_transitions_total",
    help: "Retention site transitions",
    labelNames: ["operation", "outcome"] as const,
  });
  readonly #auditCleanupDuration = this.#histogram({
    name: "page_audit_cleanup_duration_seconds",
    help: "Audit cleanup duration in seconds",
    labelNames: ["outcome"] as const,
    buckets: [...DURATION_BUCKETS],
  });
  readonly #auditCleanupDeleted = this.#counter({
    name: "page_audit_cleanup_deleted_total",
    help: "Audit rows deleted",
  });
  readonly #retentionLastRun = this.#gauge({
    name: "page_retention_last_run_timestamp_seconds",
    help: "Most recent retention sweep start time",
  });
  readonly #retentionLastSuccess = this.#gauge({
    name: "page_retention_last_success_timestamp_seconds",
    help: "Most recent successful retention sweep time",
  });
  readonly #retentionFailures = this.#gauge({
    name: "page_retention_consecutive_failures",
    help: "Consecutive retention sweep failures",
  });
  readonly #auditLastRun = this.#gauge({
    name: "page_audit_cleanup_last_run_timestamp_seconds",
    help: "Most recent audit cleanup request time",
  });
  readonly #auditLastSuccess = this.#gauge({
    name: "page_audit_cleanup_last_success_timestamp_seconds",
    help: "Most recent successful audit cleanup time",
  });
  readonly #auditFailures = this.#gauge({
    name: "page_audit_cleanup_consecutive_failures",
    help: "Consecutive audit cleanup failures",
  });
  readonly #auditPending = this.#gauge({
    name: "page_audit_cleanup_pending",
    help: "Whether audit cleanup is pending",
  });
  readonly #processRss = this.#gauge({
    name: "page_process_resident_memory_bytes",
    help: "Process resident memory in bytes",
  });
  readonly #processHeap = this.#gauge({
    name: "page_process_heap_used_bytes",
    help: "Process heap used in bytes",
  });
  readonly #cpuUser = this.#counter({
    name: "page_process_cpu_user_seconds_total",
    help: "Process lifetime user CPU seconds",
  });
  readonly #cpuSystem = this.#counter({
    name: "page_process_cpu_system_seconds_total",
    help: "Process lifetime system CPU seconds",
  });
  readonly #cpu10 = this.#gauge({
    name: "page_process_cpu_utilization_10s_ratio",
    help: "CPU utilization over a complete 10 second window",
  });
  readonly #cpu10Available = this.#gauge({
    name: "page_process_cpu_utilization_10s_available",
    help: "Whether the complete 10 second CPU window is available",
  });
  readonly #cpu60 = this.#gauge({
    name: "page_process_cpu_utilization_60s_ratio",
    help: "CPU utilization over a complete 60 second window",
  });
  readonly #cpu60Available = this.#gauge({
    name: "page_process_cpu_utilization_60s_available",
    help: "Whether the complete 60 second CPU window is available",
  });
  readonly #eventLoopLag = this.#gauge({
    name: "page_nodejs_event_loop_lag_seconds",
    help: "Mean event loop lag over the latest sampling interval",
  });
  readonly #eventLoopLagP95 = this.#gauge({
    name: "page_nodejs_event_loop_lag_p95_seconds",
    help: "Event loop lag p95 over the latest sampling interval",
  });
  readonly #uptime = this.#gauge({
    name: "page_process_uptime_seconds",
    help: "Process uptime in seconds",
  });

  public constructor() {
    this.#mutationDepth.set(0);
    this.#retentionLastRun.set(0);
    this.#retentionLastSuccess.set(0);
    this.#retentionFailures.set(0);
    this.#auditLastRun.set(0);
    this.#auditLastSuccess.set(0);
    this.#auditFailures.set(0);
    this.#auditPending.set(0);
    this.#cpu10.set(0);
    this.#cpu10Available.set(0);
    this.#cpu60.set(0);
    this.#cpu60Available.set(0);
  }

  #counter<T extends string>(config: CounterConfiguration<T>): Counter<T> {
    return new Counter({ ...config, registers: [this.registry] });
  }
  #gauge<T extends string>(config: GaugeConfiguration<T>): Gauge<T> {
    return new Gauge({ ...config, registers: [this.registry] });
  }
  #histogram<T extends string>(
    config: HistogramConfiguration<T>,
  ): Histogram<T> {
    return new Histogram({ ...config, registers: [this.registry] });
  }

  public httpStarted(input: HttpMetricInput): void {
    this.#httpInFlight.inc(input);
  }
  public httpCompleted(input: HttpCompletionMetricInput): void {
    const labels = {
      plane: input.plane,
      operation: input.operation,
      method: input.method,
      status_class: input.statusClass,
      outcome: input.outcome,
    };
    this.#httpInFlight.dec({
      plane: input.plane,
      operation: input.operation,
      method: input.method,
    });
    this.#httpRequests.inc(labels);
    this.#httpDuration.observe(labels, input.durationSeconds);
  }
  public artifactCompleted(input: {
    method: "GET" | "HEAD";
    outcome: MetricsOutcome;
    durationSeconds: number;
  }): void {
    const labels = { method: input.method, outcome: input.outcome };
    this.#artifactRequests.inc(labels);
    this.#artifactDuration.observe(labels, input.durationSeconds);
  }
  public artifactBytesServed(method: "GET", bytes: number): void {
    if (bytes > 0) this.#artifactBytes.inc({ method }, bytes);
  }
  public publishCompleted(input: {
    sourceKind: "html" | "zip";
    outcome: MetricsOutcome;
    durationSeconds: number;
  }): void {
    const labels = { source_kind: input.sourceKind, outcome: input.outcome };
    this.#publishOperations.inc(labels);
    this.#publishDuration.observe(labels, input.durationSeconds);
  }
  public publishUploadAccepted(
    sourceKind: "html" | "zip",
    bytes: number,
  ): void {
    if (bytes > 0) this.#publishBytes.inc({ source_kind: sourceKind }, bytes);
  }
  public mutationDepthChanged(depth: number): void {
    this.#mutationDepth.set(depth);
  }
  public mutationWaited(operation: MutationOperation, seconds: number): void {
    this.#mutationWait.observe({ operation }, seconds);
  }
  public storageCompleted(input: {
    operation: StorageOperation;
    outcome: MetricsOutcome;
    durationSeconds: number;
  }): void {
    this.#storageDuration.observe(
      { operation: input.operation, outcome: input.outcome },
      input.durationSeconds,
    );
    if (input.outcome === "failed")
      this.#storageFailures.inc({ operation: input.operation });
  }
  public cleanupFailed(
    component: CleanupComponent,
    operation: CleanupOperation,
  ): void {
    this.#cleanupFailures.inc({ component, operation });
  }
  public sqliteTransactionCompleted(input: {
    operation: SqliteOperation;
    outcome: MetricsOutcome;
    durationSeconds: number;
    busy: boolean;
  }): void {
    this.#sqliteDuration.observe(
      { operation: input.operation, outcome: input.outcome },
      input.durationSeconds,
    );
    if (input.busy) this.#sqliteBusy.inc({ operation: input.operation });
  }
  public auditWriteCompleted(
    operation: AuditAction,
    outcome: MetricsOutcome,
  ): void {
    this.#auditWrites.inc({ operation, outcome });
  }
  public auditWriteFailed(input: {
    operation: AuditAction;
    outcome: "rejected" | "failed";
  }): void {
    this.#auditWriteFailures.inc(input);
  }
  public retentionSweepCompleted(
    outcome: MetricsOutcome,
    durationSeconds: number,
  ): void {
    this.#retentionSweepDuration.observe({ outcome }, durationSeconds);
  }
  public retentionTransition(
    operation: "expired" | "restored" | "purged",
    outcome: MetricsOutcome,
    count = 1,
  ): void {
    if (count > 0)
      this.#retentionTransitions.inc({ operation, outcome }, count);
  }
  public auditCleanupCompleted(input: {
    outcome: MetricsOutcome;
    durationSeconds: number;
    deletedCount: number;
  }): void {
    this.#auditCleanupDuration.observe(
      { outcome: input.outcome },
      input.durationSeconds,
    );
    if (input.deletedCount > 0)
      this.#auditCleanupDeleted.inc(input.deletedCount);
  }
  public retentionRunStarted(timestampSeconds: number): void {
    this.#retentionLastRun.set(timestampSeconds);
  }
  public retentionRunSucceeded(timestampSeconds: number): void {
    this.#retentionLastSuccess.set(timestampSeconds);
    this.#retentionFailures.set(0);
  }
  public retentionRunFailed(): void {
    this.#retentionFailures.inc();
  }
  public auditCleanupRunStarted(timestampSeconds: number): void {
    this.#auditLastRun.set(timestampSeconds);
  }
  public auditCleanupRunSucceeded(timestampSeconds: number): void {
    this.#auditLastSuccess.set(timestampSeconds);
    this.#auditFailures.set(0);
  }
  public auditCleanupRunFailed(): void {
    this.#auditFailures.inc();
  }
  public auditCleanupPending(pending: boolean): void {
    this.#auditPending.set(pending ? 1 : 0);
  }
  public setProcessSample(sample: ProcessMetricSample): void {
    this.#processRss.set(sample.residentMemoryBytes);
    this.#processHeap.set(sample.heapUsedBytes);
    this.#cpuUser.reset();
    this.#cpuUser.inc(sample.cpuUserSeconds);
    this.#cpuSystem.reset();
    this.#cpuSystem.inc(sample.cpuSystemSeconds);
    this.#cpu10.set(sample.cpuUtilization10sRatio);
    this.#cpu10Available.set(sample.cpuUtilization10sAvailable ? 1 : 0);
    this.#cpu60.set(sample.cpuUtilization60sRatio);
    this.#cpu60Available.set(sample.cpuUtilization60sAvailable ? 1 : 0);
    this.#eventLoopLag.set(sample.eventLoopLagSeconds);
    this.#eventLoopLagP95.set(sample.eventLoopLagP95Seconds);
    this.#uptime.set(sample.uptimeSeconds);
  }
}

export const NOOP_METRICS: MetricsObserver = {
  httpStarted() {},
  httpCompleted() {},
  artifactCompleted() {},
  artifactBytesServed() {},
  publishCompleted() {},
  publishUploadAccepted() {},
  mutationDepthChanged() {},
  mutationWaited() {},
  storageCompleted() {},
  cleanupFailed() {},
  sqliteTransactionCompleted() {},
  auditWriteCompleted() {},
  auditWriteFailed() {},
  retentionSweepCompleted() {},
  retentionTransition() {},
  auditCleanupCompleted() {},
  retentionRunStarted() {},
  retentionRunSucceeded() {},
  retentionRunFailed() {},
  auditCleanupRunStarted() {},
  auditCleanupRunSucceeded() {},
  auditCleanupRunFailed() {},
  auditCleanupPending() {},
  setProcessSample() {},
};
