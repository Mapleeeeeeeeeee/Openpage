import Database from "better-sqlite3";

import {
  type Deployment,
  type SourceKind,
  SqliteDeploymentRepository,
} from "./deployment-repository.js";

export type SiteSummary = {
  id: string;
  name: string;
  slug: string;
  isSystem: boolean;
  activeDeploymentId: string;
  createdAt: string;
  updatedAt: string;
};

export type SiteDetail = SiteSummary & {
  deployments: Deployment[];
};

export type ActiveSite = {
  siteId: string;
  activeDeploymentId: string;
  deploymentKey: string;
};

export type DeploymentRecord = {
  deploymentId: string;
  sourceKind: SourceKind;
  sourceFilename: string;
  fileCount: number;
  totalBytes: number;
  createdAt: string;
};

export type CreateSiteRecord = DeploymentRecord & {
  siteId: string;
  name: string;
  slug: string;
  isSystem: boolean;
  createdAt: string;
  updatedAt: string;
};

export type AddDeploymentRecord = DeploymentRecord & {
  siteId: string;
  updatedAt: string;
};

export interface SiteRepository {
  list(): SiteSummary[];
  exists(siteId: string): boolean;
  findDetailById(siteId: string): SiteDetail | null;
  findActiveBySlug(slug: string): ActiveSite | null;
  createWithInitialDeployment(input: CreateSiteRecord): SiteDetail;
  addAndActivateDeployment(input: AddDeploymentRecord): SiteDetail;
  activateDeployment(
    siteId: string,
    deploymentId: string,
    updatedAt: string,
  ): SiteDetail | null;
  delete(siteId: string): boolean;
  listReferencedDeploymentKeys(): ReadonlySet<string>;
}

export class SlugConflictError extends Error {
  public constructor(slug: string) {
    super(`A site with slug '${slug}' already exists`);
    this.name = "SlugConflictError";
  }
}

export class DeploymentVersionConflictError extends Error {
  public constructor(siteId: string) {
    super(`Could not allocate a deployment version for site '${siteId}'`);
    this.name = "DeploymentVersionConflictError";
  }
}

type SiteRow = {
  id: string;
  name: string;
  slug: string;
  is_system: 0 | 1;
  active_deployment_id: string;
  created_at: string;
  updated_at: string;
};

const SQLITE_CONSTRAINT_UNIQUE = "SQLITE_CONSTRAINT_UNIQUE";
const SITES_SLUG_CONSTRAINT = "sites.slug";
const DEPLOYMENT_VERSION_CONSTRAINT =
  "deployments.site_id, deployments.version_number";

export class SqliteSiteRepository implements SiteRepository {
  readonly #database: Database.Database;
  readonly #deploymentRepository: SqliteDeploymentRepository;
  readonly #listSitesStatement: Database.Statement<[], SiteRow>;
  readonly #siteExistsStatement: Database.Statement<
    [string],
    { site_exists: 1 }
  >;
  readonly #findSiteByIdStatement: Database.Statement<[string], SiteRow>;
  readonly #findActiveBySlugStatement: Database.Statement<
    [string],
    { site_id: string; active_deployment_id: string }
  >;
  readonly #insertSiteStatement: Database.Statement<
    [string, string, string, number, string, string, string]
  >;
  readonly #insertDeploymentStatement: Database.Statement<
    [string, string, number, SourceKind, string, number, number, string]
  >;
  readonly #nextVersionStatement: Database.Statement<[string], { next_version: number }>;
  readonly #activateDeploymentStatement: Database.Statement<[string, string, string]>;
  readonly #deploymentBelongsToSiteStatement: Database.Statement<
    [string, string],
    { deployment_exists: 1; is_active: number }
  >;
  readonly #deleteSiteStatement: Database.Statement<[string]>;
  readonly #listDeploymentKeysStatement: Database.Statement<
    [],
    { site_id: string; deployment_id: string }
  >;

  public constructor(database: Database.Database) {
    this.#database = database;
    this.#deploymentRepository = new SqliteDeploymentRepository(database);
    this.#listSitesStatement = database.prepare<[], SiteRow>(`
      SELECT id, name, slug, is_system, active_deployment_id, created_at, updated_at
      FROM sites
      ORDER BY updated_at DESC
    `);
    this.#siteExistsStatement = database.prepare<
      [string],
      { site_exists: 1 }
    >("SELECT 1 AS site_exists FROM sites WHERE id = ?");
    this.#findSiteByIdStatement = database.prepare<[string], SiteRow>(`
      SELECT id, name, slug, is_system, active_deployment_id, created_at, updated_at
      FROM sites
      WHERE id = ?
    `);
    this.#findActiveBySlugStatement = database.prepare<
      [string],
      { site_id: string; active_deployment_id: string }
    >(`
      SELECT id AS site_id, active_deployment_id
      FROM sites
      WHERE slug = ? COLLATE NOCASE
    `);
    this.#insertSiteStatement = database.prepare(`
      INSERT INTO sites (
        id, name, slug, is_system, active_deployment_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    this.#insertDeploymentStatement = database.prepare(`
      INSERT INTO deployments (
        id, site_id, version_number, source_kind, source_filename,
        file_count, total_bytes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.#nextVersionStatement = database.prepare<[string], { next_version: number }>(`
      SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version
      FROM deployments
      WHERE site_id = ?
    `);
    this.#activateDeploymentStatement = database.prepare(`
      UPDATE sites
      SET active_deployment_id = ?, updated_at = ?
      WHERE id = ?
    `);
    this.#deploymentBelongsToSiteStatement = database.prepare(`
      SELECT
        1 AS deployment_exists,
        deployments.id = sites.active_deployment_id AS is_active
      FROM deployments
      INNER JOIN sites ON sites.id = deployments.site_id
      WHERE deployments.site_id = ? AND deployments.id = ?
    `);
    this.#deleteSiteStatement = database.prepare("DELETE FROM sites WHERE id = ?");
    this.#listDeploymentKeysStatement = database.prepare(`
      SELECT site_id, id AS deployment_id
      FROM deployments
    `);
  }

  public list(): SiteSummary[] {
    return this.#listSitesStatement.all().map(mapSiteRow);
  }

  public exists(siteId: string): boolean {
    return this.#siteExistsStatement.get(siteId) !== undefined;
  }

  public findDetailById(siteId: string): SiteDetail | null {
    const site = this.#findSiteByIdStatement.get(siteId);
    if (site === undefined) {
      return null;
    }

    return {
      ...mapSiteRow(site),
      deployments: this.#deploymentRepository.listBySiteId(siteId),
    };
  }

  public findActiveBySlug(slug: string): ActiveSite | null {
    const activeSite = this.#findActiveBySlugStatement.get(slug);
    if (activeSite === undefined) {
      return null;
    }

    return {
      siteId: activeSite.site_id,
      activeDeploymentId: activeSite.active_deployment_id,
      deploymentKey: deploymentKey(
        activeSite.site_id,
        activeSite.active_deployment_id,
      ),
    };
  }

  public createWithInitialDeployment(input: CreateSiteRecord): SiteDetail {
    try {
      return this.#database.transaction(() => {
        this.#insertSiteStatement.run(
          input.siteId,
          input.name,
          input.slug,
          input.isSystem ? 1 : 0,
          input.deploymentId,
          input.createdAt,
          input.updatedAt,
        );
        this.#insertDeployment(input, 1);

        return this.#requireDetail(input.siteId);
      }).immediate();
    } catch (error: unknown) {
      if (isUniqueConstraint(error, SITES_SLUG_CONSTRAINT)) {
        throw new SlugConflictError(input.slug);
      }
      throw error;
    }
  }

  public addAndActivateDeployment(input: AddDeploymentRecord): SiteDetail {
    try {
      return this.#database.transaction(() => {
        const nextVersion = this.#nextVersionStatement.get(input.siteId)!;

        this.#insertDeployment(input, nextVersion.next_version);
        const result = this.#activateDeploymentStatement.run(
          input.deploymentId,
          input.updatedAt,
          input.siteId,
        );
        if (result.changes !== 1) {
          throw new Error(`Site '${input.siteId}' disappeared during deployment`);
        }

        return this.#requireDetail(input.siteId);
      }).immediate();
    } catch (error: unknown) {
      if (isUniqueConstraint(error, DEPLOYMENT_VERSION_CONSTRAINT)) {
        throw new DeploymentVersionConflictError(input.siteId);
      }
      throw error;
    }
  }

  public activateDeployment(
    siteId: string,
    deploymentId: string,
    updatedAt: string,
  ): SiteDetail | null {
    return this.#database.transaction(() => {
      const deployment = this.#deploymentBelongsToSiteStatement.get(
        siteId,
        deploymentId,
      );
      if (deployment === undefined) {
        return null;
      }
      if (deployment.is_active === 1) {
        return this.#requireDetail(siteId);
      }

      this.#activateDeploymentStatement.run(deploymentId, updatedAt, siteId);
      return this.#requireDetail(siteId);
    }).immediate();
  }

  public delete(siteId: string): boolean {
    return this.#database.transaction(() => {
      return this.#deleteSiteStatement.run(siteId).changes === 1;
    }).immediate();
  }

  public listReferencedDeploymentKeys(): ReadonlySet<string> {
    return new Set(
      this.#listDeploymentKeysStatement
        .all()
        .map((row) => deploymentKey(row.site_id, row.deployment_id)),
    );
  }

  #insertDeployment(input: DeploymentRecord & { siteId: string }, version: number): void {
    this.#insertDeploymentStatement.run(
      input.deploymentId,
      input.siteId,
      version,
      input.sourceKind,
      input.sourceFilename,
      input.fileCount,
      input.totalBytes,
      input.createdAt,
    );
  }

  #requireDetail(siteId: string): SiteDetail {
    const detail = this.findDetailById(siteId);
    if (detail === null) {
      throw new Error(`Site '${siteId}' was not found after a successful write`);
    }
    return detail;
  }
}

function mapSiteRow(row: SiteRow): SiteSummary {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    isSystem: row.is_system === 1,
    activeDeploymentId: row.active_deployment_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function deploymentKey(siteId: string, deploymentId: string): string {
  return `${siteId}/${deploymentId}`;
}

function isUniqueConstraint(error: unknown, columnNames: string): boolean {
  return (
    error instanceof Database.SqliteError &&
    error.code === SQLITE_CONSTRAINT_UNIQUE &&
    error.message.includes(columnNames)
  );
}
