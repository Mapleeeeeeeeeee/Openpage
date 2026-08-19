ALTER TABLE deployments
ADD COLUMN label TEXT
  CHECK (label IS NULL OR length(trim(label)) BETWEEN 1 AND 120);
