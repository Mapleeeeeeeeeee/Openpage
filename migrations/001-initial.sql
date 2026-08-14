CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
) STRICT;

CREATE TABLE sites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  slug TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (
    length(slug) BETWEEN 1 AND 63
    AND slug = lower(slug)
    AND slug NOT GLOB '*[^a-z0-9-]*'
    AND substr(slug, 1, 1) <> '-'
    AND substr(slug, -1, 1) <> '-'
  ),
  active_deployment_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (id, active_deployment_id)
    REFERENCES deployments (site_id, id)
    DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE deployments (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('html', 'zip')),
  source_filename TEXT NOT NULL CHECK (length(source_filename) BETWEEN 1 AND 255),
  file_count INTEGER NOT NULL CHECK (file_count > 0),
  total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
  created_at TEXT NOT NULL,
  UNIQUE (site_id, id),
  UNIQUE (site_id, version_number)
) STRICT;

CREATE INDEX deployments_by_site_and_version
  ON deployments (site_id, version_number DESC);

CREATE INDEX sites_by_updated_at
  ON sites (updated_at DESC);
