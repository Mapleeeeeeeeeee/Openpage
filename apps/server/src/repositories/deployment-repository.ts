import type Database from "better-sqlite3";
import type { SourceKind } from "@static-html-publishing/contracts";

export type { SourceKind } from "@static-html-publishing/contracts";

export type Deployment = {
  id: string;
  siteId: string;
  versionNumber: number;
  label: string;
  sourceKind: SourceKind;
  sourceFilename: string;
  fileCount: number;
  totalBytes: number;
  createdAt: string;
  isActive: boolean;
};

type DeploymentRow = {
  id: string;
  site_id: string;
  version_number: number;
  label: string | null;
  source_kind: SourceKind;
  source_filename: string;
  file_count: number;
  total_bytes: number;
  created_at: string;
  is_active: number;
};

export class SqliteDeploymentRepository {
  readonly #findBySiteStatement: Database.Statement<[string], DeploymentRow>;

  public constructor(database: Database.Database) {
    this.#findBySiteStatement = database.prepare<[string], DeploymentRow>(`
      SELECT
        deployments.id,
        deployments.site_id,
        deployments.version_number,
        deployments.label,
        deployments.source_kind,
        deployments.source_filename,
        deployments.file_count,
        deployments.total_bytes,
        deployments.created_at,
        deployments.id = sites.active_deployment_id AS is_active
      FROM deployments
      INNER JOIN sites ON sites.id = deployments.site_id
      WHERE deployments.site_id = ?
      ORDER BY deployments.version_number DESC
    `);
  }

  public listBySiteId(siteId: string): Deployment[] {
    return this.#findBySiteStatement.all(siteId).map(mapDeploymentRow);
  }
}

export function mapDeploymentRow(row: DeploymentRow): Deployment {
  return {
    id: row.id,
    siteId: row.site_id,
    versionNumber: row.version_number,
    label: deploymentLabel(row.label, row.version_number),
    sourceKind: row.source_kind,
    sourceFilename: row.source_filename,
    fileCount: row.file_count,
    totalBytes: row.total_bytes,
    createdAt: row.created_at,
    isActive: row.is_active === 1,
  };
}

function deploymentLabel(label: string | null, versionNumber: number): string {
  if (label !== null) {
    return label;
  }
  return versionNumber === 1
    ? "Initial deployment"
    : `Deployment ${versionNumber}`;
}
