CREATE TABLE audit_events (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
  request_id TEXT,
  correlation_id TEXT NOT NULL CHECK (length(correlation_id) = 36),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('anonymous', 'system')),
  actor_id TEXT,
  action TEXT NOT NULL CHECK (action IN (
    'site.created', 'deployment.published', 'deployment.rolled_back',
    'retention.changed', 'site.restored', 'site.expired',
    'site.purged', 'site.deleted', 'system_demo.seeded', 'system_demo.updated'
  )),
  resource_type TEXT NOT NULL CHECK (resource_type = 'site'),
  resource_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'rejected', 'failed')),
  error_code TEXT,
  metadata_json TEXT NOT NULL CHECK (
    json_valid(metadata_json)
    AND json_type(metadata_json) = 'object'
    AND length(CAST(metadata_json AS BLOB)) <= 4096
  ),
  CHECK ((outcome = 'succeeded' AND error_code IS NULL)
      OR (outcome <> 'succeeded' AND error_code IS NOT NULL)),
  CHECK (error_code IS NULL OR error_code IN (
    'INVALID_INPUT', 'SLUG_CONFLICT', 'SITE_NOT_FOUND', 'SITE_EXPIRED',
    'SITE_NOT_EXPIRED', 'SYSTEM_SITE_IMMUTABLE', 'DEPLOYMENT_NOT_FOUND',
    'STALE_DEPLOYMENT', 'LIMIT_EXCEEDED', 'INVALID_ARTIFACT',
    'INTERNAL_ERROR', 'AUDIT_QUERY_TEMPORARILY_UNAVAILABLE'
  )),
  CHECK (actor_id IS NULL)
) STRICT;

CREATE INDEX audit_events_order ON audit_events (occurred_at DESC, id DESC);
CREATE INDEX audit_events_resource_order
  ON audit_events (resource_id, occurred_at DESC, id DESC);
CREATE INDEX audit_events_action_order
  ON audit_events (action, occurred_at DESC, id DESC);
CREATE INDEX audit_events_outcome_order
  ON audit_events (outcome, occurred_at DESC, id DESC);

CREATE TABLE audit_snapshot_leases (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  upper_occurred_at INTEGER,
  upper_id TEXT,
  filter_since INTEGER,
  filter_action TEXT,
  filter_resource_id TEXT,
  filter_outcome TEXT,
  CHECK ((upper_occurred_at IS NULL) = (upper_id IS NULL))
) STRICT;

CREATE INDEX audit_snapshot_leases_by_expiry
  ON audit_snapshot_leases (expires_at, id);

CREATE TABLE audit_cleanup_state (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  pending INTEGER NOT NULL CHECK (pending IN (0, 1)),
  requested_at INTEGER,
  cutoff_at INTEGER,
  CHECK ((pending = 0 AND requested_at IS NULL AND cutoff_at IS NULL)
      OR (pending = 1 AND requested_at IS NOT NULL AND cutoff_at IS NOT NULL))
) STRICT;

INSERT INTO audit_cleanup_state (
  singleton_id, pending, requested_at, cutoff_at
) VALUES (1, 0, NULL, NULL);
