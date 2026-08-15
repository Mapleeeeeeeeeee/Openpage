CREATE TABLE site_retention (
  site_id TEXT PRIMARY KEY REFERENCES sites (id) ON DELETE CASCADE,
  retention_days INTEGER
    CHECK (retention_days IS NULL OR retention_days BETWEEN 1 AND 365),
  lifecycle_status TEXT NOT NULL
    CHECK (lifecycle_status IN ('active', 'expired')),
  last_activity_at TEXT NOT NULL,
  expires_at TEXT,
  expired_at TEXT,
  purge_after TEXT,
  CHECK (
    (
      lifecycle_status = 'active'
      AND expired_at IS NULL
      AND purge_after IS NULL
      AND (
        (retention_days IS NULL AND expires_at IS NULL)
        OR (retention_days IS NOT NULL AND expires_at IS NOT NULL)
      )
    )
    OR
    (
      lifecycle_status = 'expired'
      AND retention_days IS NOT NULL
      AND expires_at IS NOT NULL
      AND expired_at IS NOT NULL
      AND purge_after IS NOT NULL
    )
  ),
  CHECK (expired_at IS NULL OR purge_after > expired_at)
) STRICT;

INSERT INTO site_retention (
  site_id,
  retention_days,
  lifecycle_status,
  last_activity_at,
  expires_at,
  expired_at,
  purge_after
)
SELECT
  sites.id,
  CASE WHEN sites.is_system = 1 THEN NULL ELSE 14 END,
  'active',
  migration_context.applied_at,
  CASE
    WHEN sites.is_system = 1 THEN NULL
    ELSE strftime(
      '%Y-%m-%dT%H:%M:%fZ',
      migration_context.applied_at,
      '+14 days'
    )
  END,
  NULL,
  NULL
FROM sites
CROSS JOIN migration_context;

CREATE INDEX site_retention_due_expiry
  ON site_retention (expires_at, site_id)
  WHERE lifecycle_status = 'active' AND retention_days IS NOT NULL;

CREATE INDEX site_retention_due_purge
  ON site_retention (purge_after, site_id)
  WHERE lifecycle_status = 'expired';
