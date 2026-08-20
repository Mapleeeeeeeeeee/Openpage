ALTER TABLE audit_snapshot_leases RENAME TO audit_snapshot_leases_v1;

CREATE TABLE audit_snapshot_leases (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  upper_occurred_at INTEGER,
  upper_id TEXT,
  upper_rowid INTEGER,
  after_occurred_at INTEGER,
  after_id TEXT,
  filter_since INTEGER,
  filter_action TEXT,
  filter_resource_id TEXT,
  filter_outcome TEXT,
  filter_limit INTEGER NOT NULL CHECK (filter_limit BETWEEN 1 AND 500),
  CHECK ((upper_occurred_at IS NULL) = (upper_id IS NULL)),
  CHECK ((upper_occurred_at IS NULL) = (upper_rowid IS NULL)),
  CHECK ((after_occurred_at IS NULL) = (after_id IS NULL))
) STRICT;

DROP TABLE audit_snapshot_leases_v1;

CREATE INDEX audit_snapshot_leases_by_expiry
  ON audit_snapshot_leases (expires_at, id);
