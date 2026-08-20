import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

type TemplateDatabase = {
  exec(sql: string): void;
  prepare(sql: string): { run(...parameters: unknown[]): unknown };
  transaction<T>(work: () => T): () => T;
};

export async function seedRetentionTemplate(input: {
  database: TemplateDatabase;
  dataDirectory: string;
  siteCount: 100 | 1_000 | 10_000;
  now: Date;
}): Promise<void> {
  if (!Number.isFinite(input.now.getTime()))
    throw new Error("Invalid template clock");
  const due = new Date(input.now.getTime() - 86_400_000).toISOString();
  const future = new Date(input.now.getTime() + 86_400_000).toISOString();
  const expiredAt = new Date(
    input.now.getTime() - 8 * 86_400_000,
  ).toISOString();
  const insertDeployment = input.database.prepare(
    "INSERT INTO deployments (id, site_id, version_number, source_kind, source_filename, file_count, total_bytes, created_at, label) VALUES (?, ?, 1, 'html', 'index.html', 1, 1, ?, NULL)",
  );
  const insertSite = input.database.prepare(
    "INSERT INTO sites (id, name, slug, active_deployment_id, created_at, updated_at, is_system) VALUES (?, ?, ?, ?, ?, ?, 0)",
  );
  const insertRetention = input.database.prepare(
    "INSERT INTO site_retention (site_id, retention_days, lifecycle_status, last_activity_at, expires_at, expired_at, purge_after) VALUES (?, 14, ?, ?, ?, ?, ?)",
  );
  input.database.transaction(() => {
    input.database.exec(
      "DELETE FROM audit_events; DELETE FROM site_retention; DELETE FROM deployments; DELETE FROM sites;",
    );
    for (let index = 0; index < input.siteCount; index += 1) {
      const siteId = retentionFixtureUuid(index, 1);
      const deploymentId = retentionFixtureUuid(index, 2);
      const slug = `perf-${String(index).padStart(5, "0")}`;
      insertSite.run(siteId, slug, slug, deploymentId, due, due);
      insertDeployment.run(deploymentId, siteId, due);
      if (index < input.siteCount * 0.5)
        insertRetention.run(siteId, "active", due, due, null, null);
      else if (index < input.siteCount * 0.75)
        insertRetention.run(siteId, "expired", due, due, expiredAt, due);
      else insertRetention.run(siteId, "active", due, future, null, null);
    }
  })();

  const artifacts = path.join(input.dataDirectory, "artifacts");
  await rm(artifacts, { recursive: true, force: true });
  await mkdir(artifacts, { recursive: true });
  for (let index = 0; index < input.siteCount; index += 1) {
    const deploymentDirectory = path.join(
      artifacts,
      retentionFixtureUuid(index, 1),
      retentionFixtureUuid(index, 2),
    );
    await mkdir(deploymentDirectory, { recursive: true });
    await writeFile(path.join(deploymentDirectory, "index.html"), "x");
  }
}

export function retentionFixtureUuid(index: number, salt: number): string {
  const suffix = BigInt(index * 10 + salt)
    .toString(16)
    .padStart(12, "0");
  return `00000000-0000-4000-8000-${suffix}`;
}
