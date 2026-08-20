import { describe, expect, it } from "vitest";

import {
  ApplicationMetrics,
  parseManagementHttpOperation,
} from "./metrics.js";

describe("ApplicationMetrics", () => {
  it("keeps each application registry isolated and exposes only closed labels", async () => {
    const first = new ApplicationMetrics();
    const second = new ApplicationMetrics();

    first.httpStarted({
      plane: "management",
      operation: "createSite",
      method: "POST",
    });
    first.httpCompleted({
      plane: "management",
      operation: "createSite",
      method: "POST",
      statusClass: "2xx",
      outcome: "succeeded",
      durationSeconds: 0.25,
    });
    first.artifactCompleted({
      method: "GET",
      outcome: "succeeded",
      durationSeconds: 0.01,
    });
    first.artifactBytesServed("GET", 42);

    const firstText = await first.registry.metrics();
    const secondText = await second.registry.metrics();
    expect(firstText).toContain(
      'page_http_requests_total{plane="management",operation="createSite",method="POST",status_class="2xx",outcome="succeeded"} 1',
    );
    expect(firstText).toContain(
      'page_artifact_bytes_served_total{method="GET"} 42',
    );
    expect(secondText).not.toContain("page_http_requests_total{");
    expect(firstText).not.toMatch(
      /site_id|slug|deployment_id|request_id|filename|url|error=/u,
    );
  });

  it("accepts fixed operation IDs and rejects an unknown runtime adapter value", () => {
    expect(parseManagementHttpOperation("createSite")).toBe("createSite");
    expect(() => parseManagementHttpOperation("/api/sites/user-input")).toThrow(
      TypeError,
    );

    if (false) {
      const metrics = new ApplicationMetrics();
      metrics.httpStarted({
        plane: "management",
        // @ts-expect-error raw paths are not valid metric operations
        operation: "/api/sites/user-input",
        method: "GET",
      });
      metrics.sqliteTransactionCompleted({
        // @ts-expect-error database operation labels are closed
        operation: "user-input",
        outcome: "failed",
        durationSeconds: 0,
        busy: false,
      });
    }
  });

  it("registers exactly the architecture metric families without global collectors", async () => {
    const metrics = new ApplicationMetrics();
    const names = (await metrics.registry.getMetricsAsJSON())
      .map((metric) => metric.name)
      .sort();

    expect(names).toEqual(EXPECTED_NAMES);
    expect(
      names.some(
        (name) => name.startsWith("process_") || name.startsWith("nodejs_"),
      ),
    ).toBe(false);
  });

  it("exports operational boundary results with their specified units and reset semantics", async () => {
    const metrics = new ApplicationMetrics();
    metrics.publishCompleted({
      sourceKind: "zip",
      outcome: "failed",
      durationSeconds: 2.5,
    });
    metrics.publishUploadAccepted("zip", 128);
    metrics.mutationDepthChanged(3);
    metrics.mutationWaited("retentionSweep", 0.25);
    metrics.storageCompleted({
      operation: "remove",
      outcome: "failed",
      durationSeconds: 1,
    });
    metrics.cleanupFailed("audit", "cleanup");
    metrics.sqliteTransactionCompleted({
      operation: "auditCleanup",
      outcome: "failed",
      durationSeconds: 0.5,
      busy: true,
    });
    metrics.auditWriteCompleted("site.created", "succeeded");
    metrics.auditWriteFailed({ operation: "site.created", outcome: "failed" });
    metrics.retentionSweepCompleted("failed", 4);
    metrics.retentionTransition("expired", "succeeded");
    metrics.auditCleanupCompleted({
      outcome: "succeeded",
      durationSeconds: 0.75,
      deletedCount: 7,
    });
    metrics.retentionRunStarted(100);
    metrics.retentionRunFailed();
    metrics.retentionRunSucceeded(110);
    metrics.auditCleanupRunStarted(200);
    metrics.auditCleanupRunFailed();
    metrics.auditCleanupRunSucceeded(210);
    metrics.auditCleanupPending(true);
    metrics.setProcessSample({
      residentMemoryBytes: 1_024,
      heapUsedBytes: 512,
      cpuUserSeconds: 3,
      cpuSystemSeconds: 2,
      cpuUtilization10sRatio: 1.5,
      cpuUtilization10sAvailable: true,
      cpuUtilization60sRatio: 0,
      cpuUtilization60sAvailable: false,
      eventLoopLagSeconds: 0.002,
      eventLoopLagP95Seconds: 0.004,
      uptimeSeconds: 60,
    });

    const text = await metrics.registry.metrics();
    for (const expected of [
      'page_publish_operations_total{source_kind="zip",outcome="failed"} 1',
      'page_publish_upload_bytes_total{source_kind="zip"} 128',
      "page_mutation_queue_depth 3",
      'page_storage_failures_total{operation="remove"} 1',
      'page_cleanup_failures_total{component="audit",operation="cleanup"} 1',
      'page_sqlite_busy_total{operation="auditCleanup"} 1',
      'page_audit_writes_total{operation="site.created",outcome="succeeded"} 1',
      'page_audit_write_failures_total{operation="site.created",outcome="failed"} 1',
      'page_retention_site_transitions_total{operation="expired",outcome="succeeded"} 1',
      "page_audit_cleanup_deleted_total 7",
      "page_retention_last_run_timestamp_seconds 100",
      "page_retention_last_success_timestamp_seconds 110",
      "page_retention_consecutive_failures 0",
      "page_audit_cleanup_last_run_timestamp_seconds 200",
      "page_audit_cleanup_last_success_timestamp_seconds 210",
      "page_audit_cleanup_consecutive_failures 0",
      "page_audit_cleanup_pending 1",
      "page_process_resident_memory_bytes 1024",
      "page_process_cpu_utilization_10s_ratio 1.5",
      "page_process_cpu_utilization_10s_available 1",
      "page_process_cpu_utilization_60s_available 0",
    ]) {
      expect(text).toContain(expected);
    }
  });
});

const EXPECTED_NAMES = [
  "page_artifact_bytes_served_total",
  "page_artifact_request_duration_seconds",
  "page_artifact_requests_total",
  "page_audit_cleanup_consecutive_failures",
  "page_audit_cleanup_deleted_total",
  "page_audit_cleanup_duration_seconds",
  "page_audit_cleanup_last_run_timestamp_seconds",
  "page_audit_cleanup_last_success_timestamp_seconds",
  "page_audit_cleanup_pending",
  "page_audit_write_failures_total",
  "page_audit_writes_total",
  "page_cleanup_failures_total",
  "page_http_request_duration_seconds",
  "page_http_requests_in_flight",
  "page_http_requests_total",
  "page_mutation_queue_depth",
  "page_mutation_wait_duration_seconds",
  "page_nodejs_event_loop_lag_p95_seconds",
  "page_nodejs_event_loop_lag_seconds",
  "page_process_cpu_system_seconds_total",
  "page_process_cpu_user_seconds_total",
  "page_process_cpu_utilization_10s_available",
  "page_process_cpu_utilization_10s_ratio",
  "page_process_cpu_utilization_60s_available",
  "page_process_cpu_utilization_60s_ratio",
  "page_process_heap_used_bytes",
  "page_process_resident_memory_bytes",
  "page_process_uptime_seconds",
  "page_publish_duration_seconds",
  "page_publish_operations_total",
  "page_publish_upload_bytes_total",
  "page_retention_consecutive_failures",
  "page_retention_last_run_timestamp_seconds",
  "page_retention_last_success_timestamp_seconds",
  "page_retention_site_transitions_total",
  "page_retention_sweep_duration_seconds",
  "page_sqlite_busy_total",
  "page_sqlite_transaction_duration_seconds",
  "page_storage_failures_total",
  "page_storage_operation_duration_seconds",
].sort();
