#!/usr/bin/env bash
set -euo pipefail

workspace_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$workspace_directory/scripts/lib/process-cleanup.sh"
temporary_directory="$(mktemp -d)"
server_pid=""
blocker_pid=""

cleanup() {
  terminate_process_bounded "$server_pid" 50 0.1
  terminate_process_bounded "$blocker_pid" 50 0.1
  rm -rf "$temporary_directory" || true
}
trap cleanup EXIT INT TERM

fail() {
  echo "Observability acceptance failed: $1" >&2
  for log in "$temporary_directory"/*.log; do
    if [[ -f "$log" ]]; then
      echo "Log: $log" >&2
      sed -n '1,160p' "$log" >&2
    fi
  done
  exit 1
}

free_port() {
  node --input-type=module <<'NODE'
import { createServer } from "node:net";
const server = createServer();
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || typeof address === "string") process.exit(1);
  process.stdout.write(String(address.port));
  server.close();
});
NODE
}

wait_for_health() {
  local origin="$1"
  local attempt
  for ((attempt = 0; attempt < 100; attempt += 1)); do
    if curl -fsS "$origin/health" >/dev/null 2>&1; then return 0; fi
    if ! kill -0 "$server_pid" 2>/dev/null; then return 1; fi
    sleep 0.05
  done
  return 1
}

stop_server_gracefully() {
  local attempt
  kill -TERM "$server_pid"
  for ((attempt = 0; attempt < 100; attempt += 1)); do
    if ! kill -0 "$server_pid" 2>/dev/null; then break; fi
    sleep 0.05
  done
  if kill -0 "$server_pid" 2>/dev/null; then
    fail "server required SIGKILL during normal shutdown"
  fi
  if ! wait "$server_pid"; then
    fail "server returned a non-zero status during normal shutdown"
  fi
  server_pid=""
}

start_server() {
  local data_directory="$1"
  local management_port="$2"
  local artifact_port="$3"
  local metrics_enabled="$4"
  local metrics_port="$5"
  local log_file="$6"
  NODE_ENV=production \
  MANAGEMENT_HOST=127.0.0.1 MANAGEMENT_PORT="$management_port" \
  MANAGEMENT_PUBLIC_URL="http://localhost:$management_port" \
  ARTIFACT_HOST=127.0.0.1 ARTIFACT_PORT="$artifact_port" \
  ARTIFACT_PUBLIC_BASE_URL="http://127.0.0.1:$artifact_port" \
  APP_DATA_DIR="$data_directory" AUDIT_RETENTION_DAYS=90 \
  METRICS_ENABLED="$metrics_enabled" METRICS_PORT="$metrics_port" \
  PAGE_API_TOKEN="${PAGE_API_TOKEN:-}" \
  node "$workspace_directory/apps/server/dist/main.js" >"$log_file" 2>&1 &
  server_pid=$!
}

startup_stdout="$temporary_directory/startup-failure.stdout"
startup_stderr="$temporary_directory/startup-failure.stderr"
if NODE_ENV=production MANAGEMENT_PORT=not-a-port \
  APP_DATA_DIR="$temporary_directory/private-startup-path" \
  PAGE_API_TOKEN=private-startup-token \
  node "$workspace_directory/apps/server/dist/main.js" \
  >"$startup_stdout" 2>"$startup_stderr"; then
  fail "invalid startup configuration exited successfully"
fi
[[ ! -s "$startup_stdout" ]] || fail "startup failure wrote to stdout"
node --input-type=module - "$startup_stderr" "$temporary_directory" <<'NODE' || fail "startup failure JSON was invalid"
import { readFileSync } from "node:fs";
const [, , stderrPath, privateRoot] = process.argv;
const raw = readFileSync(stderrPath, "utf8");
const lines = raw.trimEnd().split("\n");
if (lines.length !== 1) throw new Error(`expected one stderr line, received ${lines.length}`);
const event = JSON.parse(lines[0]);
const expected = {
  level: "fatal",
  component: "application",
  event: "application.start.failed",
  diagnostic: "STARTUP_FAILED",
  retryable: false,
  operation: "startApplication",
  requestId: null,
  outcome: "failed",
  errorCode: "INTERNAL_ERROR",
};
for (const [key, value] of Object.entries(expected)) {
  if (event[key] !== value) throw new Error(`${key} was ${JSON.stringify(event[key])}`);
}
if (event.error === null || !Array.isArray(event.error.frames) || event.error.frames.length === 0) throw new Error("sanitized error stack was absent");
if (raw.includes(privateRoot) || raw.includes("private-startup-token")) throw new Error("startup log exposed private input");
NODE
[[ ! -e "$temporary_directory/private-startup-path/db/app.sqlite" ]] || fail "config failure created database resources"

disabled_management_port="$(free_port)"
disabled_artifact_port="$(free_port)"
disabled_metrics_port="$(free_port)"
start_server "$temporary_directory/disabled-data" "$disabled_management_port" "$disabled_artifact_port" false "$disabled_metrics_port" "$temporary_directory/disabled.log"
wait_for_health "http://127.0.0.1:$disabled_management_port" || fail "metrics-disabled server did not become ready"
if curl -fsS --connect-timeout 1 "http://127.0.0.1:$disabled_metrics_port/metrics" >/dev/null 2>&1; then
  fail "metrics-disabled configuration opened the metrics listener"
fi
[[ "$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$disabled_management_port/metrics")" == "404" ]] || fail "management plane exposed /metrics"
terminate_process_bounded "$server_pid" 50 0.1
server_pid=""

management_port="$(free_port)"
artifact_port="$(free_port)"
metrics_port="$(free_port)"
fixture="$temporary_directory/index.html"
printf '%s\n' '<!doctype html><p>metrics acceptance</p>' >"$fixture"
start_server "$temporary_directory/enabled-data" "$management_port" "$artifact_port" true "$metrics_port" "$temporary_directory/enabled.log"
wait_for_health "http://127.0.0.1:$management_port" || fail "metrics-enabled server did not become ready"
curl -fsS "http://127.0.0.1:$metrics_port/metrics" >"$temporary_directory/baseline-metrics.txt"

create_response="$temporary_directory/create.json"
create_status="$(curl -sS -o "$create_response" -w '%{http_code}' \
  -F 'name=Metrics acceptance' -F 'slug=metrics-acceptance' \
  -F "artifact=@$fixture;type=text/html" \
  "http://127.0.0.1:$management_port/api/sites")"
[[ "$create_status" == "201" ]] || fail "management create returned $create_status"
artifact_status="$(curl -sS -o "$temporary_directory/artifact.html" -w '%{http_code}' "http://127.0.0.1:$artifact_port/s/metrics-acceptance/")"
[[ "$artifact_status" == "200" ]] || fail "artifact GET returned $artifact_status"
curl -fsS "http://127.0.0.1:$metrics_port/metrics" >"$temporary_directory/after-get-metrics.txt"
get_bytes="$(awk '/^page_artifact_bytes_served_total\{method="GET"\}/ { print $2 }' "$temporary_directory/after-get-metrics.txt")"
head_status="$(curl -sS -I -o /dev/null -w '%{http_code}' "http://127.0.0.1:$artifact_port/s/metrics-acceptance/")"
[[ "$head_status" == "200" ]] || fail "artifact HEAD returned $head_status"
curl -fsS "http://127.0.0.1:$metrics_port/metrics" >"$temporary_directory/after-head-metrics.txt"
head_bytes="$(awk '/^page_artifact_bytes_served_total\{method="GET"\}/ { print $2 }' "$temporary_directory/after-head-metrics.txt")"
[[ "$head_bytes" == "$get_bytes" ]] || fail "artifact HEAD changed served-byte counter"
missing_status="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$management_port/api/sites/11111111-1111-4111-8111-111111111111")"
[[ "$missing_status" == "404" ]] || fail "management missing-site probe returned $missing_status"
audit_status="$(curl -sS -o "$temporary_directory/audit.json" -w '%{http_code}' "http://127.0.0.1:$management_port/api/audit/events?limit=10")"
[[ "$audit_status" == "200" ]] || fail "audit query returned $audit_status"

metrics_file="$temporary_directory/metrics.txt"
metrics_status="$(curl -sS -o "$metrics_file" -w '%{http_code}' "http://127.0.0.1:$metrics_port/metrics")"
[[ "$metrics_status" == "200" ]] || fail "metrics scrape returned $metrics_status"
grep -Fq 'page_http_requests_total{plane="management",operation="createSite",method="POST",status_class="2xx",outcome="succeeded"} 1' "$metrics_file" || fail "management completion metric was absent"
grep -Fq 'page_http_requests_total{plane="artifact",operation="getArtifact",method="GET",status_class="2xx",outcome="succeeded"} 1' "$metrics_file" || fail "artifact completion metric was absent"
grep -Fq 'page_http_requests_total{plane="management",operation="getSite",method="GET",status_class="4xx",outcome="rejected"} 1' "$metrics_file" || fail "management rejected metric was absent"
grep -Fq 'page_artifact_bytes_served_total{method="GET"}' "$metrics_file" || fail "artifact byte metric was absent"
grep -Fq 'page_retention_last_run_timestamp_seconds ' "$metrics_file" || fail "retention freshness metric was absent"
grep -Fq 'page_audit_cleanup_last_success_timestamp_seconds ' "$metrics_file" || fail "audit cleanup freshness metric was absent"
grep -Fq 'page_process_resident_memory_bytes ' "$metrics_file" || fail "process RSS metric was absent"
grep -Fq 'page_process_cpu_utilization_10s_available 0' "$metrics_file" || fail "incomplete CPU window was not marked unavailable"
if grep -E '\{[^}]*\b(site_id|slug|deployment_id|request_id|filename|url|error)=' "$metrics_file" >/dev/null; then
  fail "metrics exposed a forbidden high-cardinality label"
fi
[[ "$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$artifact_port/metrics")" == "404" ]] || fail "artifact plane exposed /metrics"
[[ "$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$metrics_port/api/sites")" == "404" ]] || fail "metrics plane exposed management routes"
[[ "$(curl -sS -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$metrics_port/metrics")" == "405" ]] || fail "metrics plane accepted POST /metrics"
stop_server_gracefully
rebind_ready="$temporary_directory/rebind-ready"
BLOCKER_PORT="$metrics_port" BLOCKER_READY="$rebind_ready" node --input-type=module <<'NODE' >"$temporary_directory/rebind.log" 2>&1 &
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
const server = createServer();
server.listen(Number(process.env.BLOCKER_PORT), "127.0.0.1", () => writeFileSync(process.env.BLOCKER_READY, "ready"));
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => server.close(() => process.exit(0)));
NODE
blocker_pid=$!
for ((attempt = 0; attempt < 100; attempt += 1)); do
  if [[ -f "$rebind_ready" ]]; then break; fi
  sleep 0.05
done
[[ -f "$rebind_ready" ]] || fail "metrics port could not be rebound immediately after graceful shutdown"
terminate_process_bounded "$blocker_pid" 50 0.1
blocker_pid=""

collision_management_port="$(free_port)"
collision_artifact_port="$(free_port)"
collision_metrics_port="$(free_port)"
blocker_ready="$temporary_directory/blocker-ready"
BLOCKER_PORT="$collision_metrics_port" BLOCKER_READY="$blocker_ready" node --input-type=module <<'NODE' >"$temporary_directory/blocker.log" 2>&1 &
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
const server = createServer();
server.listen(Number(process.env.BLOCKER_PORT), "127.0.0.1", () => writeFileSync(process.env.BLOCKER_READY, "ready"));
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => server.close(() => process.exit(0)));
NODE
blocker_pid=$!
for ((attempt = 0; attempt < 100; attempt += 1)); do
  if [[ -f "$blocker_ready" ]]; then break; fi
  sleep 0.05
done
[[ -f "$blocker_ready" ]] || fail "port blocker did not become ready"
PAGE_API_TOKEN="private-collision-token" start_server "$temporary_directory/private-collision-data" "$collision_management_port" "$collision_artifact_port" true "$collision_metrics_port" "$temporary_directory/collision.log"
for ((attempt = 0; attempt < 100; attempt += 1)); do
  if ! kill -0 "$server_pid" 2>/dev/null; then break; fi
  sleep 0.05
done
if kill -0 "$server_pid" 2>/dev/null; then fail "server remained alive after metrics bind collision"; fi
if wait "$server_pid"; then fail "metrics bind collision exited successfully"; fi
server_pid=""
node --input-type=module - "$temporary_directory/collision.log" "$temporary_directory/private-collision-data" <<'NODE' || fail "metrics startup failure JSON was invalid"
import { readFileSync } from "node:fs";
const [, , logPath, privateRoot] = process.argv;
const raw = readFileSync(logPath, "utf8");
const events = raw.trimEnd().split("\n").map((line) => JSON.parse(line));
const failures = events.filter((event) => event.event === "application.start.failed");
if (failures.length !== 1) throw new Error(`expected one startup failure, received ${failures.length}`);
const failure = failures[0];
if (failure.level !== "fatal") throw new Error(`level was ${JSON.stringify(failure.level)}`);
if (failure.component !== "metrics") throw new Error(`component was ${JSON.stringify(failure.component)}`);
if (failure.diagnostic !== "STARTUP_FAILED") throw new Error(`diagnostic was ${JSON.stringify(failure.diagnostic)}`);
const errors = [failure.error];
let foundAddressInUse = false;
while (errors.length > 0) {
  const error = errors.pop();
  if (error === null || typeof error !== "object") continue;
  if (error.systemCode === "EADDRINUSE") foundAddressInUse = true;
  errors.push(error.cause, ...(Array.isArray(error.aggregate) ? error.aggregate : []));
}
if (!foundAddressInUse) throw new Error("sanitized cause omitted EADDRINUSE");
if (raw.includes(privateRoot) || raw.includes("private-collision-token")) throw new Error("metrics startup log exposed private input");
NODE
if curl -fsS --connect-timeout 1 "http://127.0.0.1:$collision_management_port/health" >/dev/null 2>&1; then fail "management listener survived metrics bind failure"; fi
if curl -fsS --connect-timeout 1 "http://127.0.0.1:$collision_artifact_port/robots.txt" >/dev/null 2>&1; then fail "artifact listener survived metrics bind failure"; fi
[[ ! -d "$temporary_directory/private-collision-data/tmp" || -z "$(find "$temporary_directory/private-collision-data/tmp" -mindepth 1 -print -quit)" ]] || fail "metrics startup failure left temporary artifact residue"
terminate_process_bounded "$blocker_pid" 50 0.1
blocker_pid=""
start_server "$temporary_directory/private-collision-data" "$collision_management_port" "$collision_artifact_port" false "$collision_metrics_port" "$temporary_directory/restart.log"
wait_for_health "http://127.0.0.1:$collision_management_port" || fail "data directory could not restart after metrics bind failure"
terminate_process_bounded "$server_pid" 50 0.1
server_pid=""

echo "Observability acceptance passed: startup fatal, disabled parity, loopback isolation, metrics labels, lifecycle cleanup"
