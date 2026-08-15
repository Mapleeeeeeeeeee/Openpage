#!/usr/bin/env bash

terminate_process_bounded() {
  local process_id="${1:-}"
  local graceful_attempts="${2:-50}"
  local poll_interval_seconds="${3:-0.1}"

  if [[ -z "$process_id" ]]; then
    return 0
  fi

  if ! kill -0 "$process_id" 2>/dev/null; then
    wait "$process_id" 2>/dev/null || true
    return 0
  fi

  kill -TERM "$process_id" 2>/dev/null || true
  local attempt
  for ((attempt = 0; attempt < graceful_attempts; attempt += 1)); do
    if ! kill -0 "$process_id" 2>/dev/null; then
      wait "$process_id" 2>/dev/null || true
      return 0
    fi
    sleep "$poll_interval_seconds" || true
  done

  if kill -0 "$process_id" 2>/dev/null; then
    kill -KILL "$process_id" 2>/dev/null || true
  fi
  wait "$process_id" 2>/dev/null || true
}
