#!/usr/bin/env bash
set -euo pipefail

workspace_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$workspace_directory/scripts/lib/process-cleanup.sh"

terminate_process_bounded "" 1 0.01

bash -c 'exit 0' &
exited_process_id=$!
wait "$exited_process_id"
terminate_process_bounded "$exited_process_id" 1 0.01

ready_file="$(mktemp)"
bash -c 'trap "" TERM; printf ready > "$1"; while true; do sleep 1; done' _ "$ready_file" &
stubborn_process_id=$!
is_ready=false
for _attempt in $(seq 1 100); do
  if [[ -s "$ready_file" ]]; then
    is_ready=true
    break
  fi
  sleep 0.01
done
rm -f "$ready_file"
if [[ "$is_ready" != true ]]; then
  kill -KILL "$stubborn_process_id" 2>/dev/null || true
  wait "$stubborn_process_id" 2>/dev/null || true
  echo "Process cleanup test failed: SIGTERM-resistant child did not start" >&2
  exit 1
fi
test_process_id=$$
(
  sleep 2
  kill -KILL "$stubborn_process_id" 2>/dev/null || true
  kill -KILL "$test_process_id" 2>/dev/null || true
) &
watchdog_process_id=$!
terminate_process_bounded "$stubborn_process_id" 5 0.05
kill -TERM "$watchdog_process_id" 2>/dev/null || true
wait "$watchdog_process_id" 2>/dev/null || true

if kill -0 "$stubborn_process_id" 2>/dev/null; then
  echo "Process cleanup test failed: SIGKILL fallback left the child running" >&2
  exit 1
fi

echo "Process cleanup test passed: empty, exited, and SIGTERM-resistant processes"
