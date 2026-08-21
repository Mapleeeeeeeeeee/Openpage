import Database from "better-sqlite3";
import {
  type AuditIdentity,
  type AuditSuccessInput,
  retentionPolicySchema,
  utcDateTimeSchema,
  type RetentionPolicy,
  type SiteLifecycle,
} from "@static-html-publishing/contracts";

import { calculateExpiresAt } from "../domain/site-retention.js";
import {
  type Deployment,
  type SourceKind,
  SqliteDeploymentRepository,
} from "./deployment-repository.js";
import {
  SqliteAuditRepository,
  type AuditWriteObserver,
  type PreparedAuditSuccess,
} from "./audit-repository.js";
import {
  NOOP_METRICS,
  type MetricsObserver,
} from "../observability/metrics.js";
import { runObservedImmediateTransaction } from "./observed-transaction.js";

export type SiteSummary = {
  id: string;
  name: string;
  slug: string;
  isSystem: boolean;
  activeDeploymentId: string;
  createdAt: string;
  updatedAt: string;
  retention: RetentionPolicy;
  lifecycle: SiteLifecycle;
};

export type SiteDetail = SiteSummary & {
  deployments: Deployment[];
};

export type ArtifactCandidate = {
  siteId: string;
  activeDeploymentId: string;
};

export type ActiveMutationResult =
  | { kind: "updated"; site: SiteDetail }
  | { kind: "missing" }
  | { kind: "expired" }
  | { kind: "system"; activeDeploymentId: string };

export type DeploymentMutationResult =
  ActiveMutationResult | { kind: "conflict"; actualActiveDeploymentId: string };

export type RestoreResult =
  | { kind: "restored"; site: SiteDetail }
  | { kind: "missing" }
  | { kind: "graceElapsed" }
  | { kind: "active" }
  | { kind: "system"; activeDeploymentId: string };

export type DeleteSiteResult =
  | { kind: "deleted" }
  | { kind: "missing" }
  | { kind: "system"; isSystem: true };

export type ExpiredSite = Readonly<{
  siteId: string;
  retentionDays: number;
}>;

export type ExpireDueSitesResult = Readonly<{
  expiredSites: readonly ExpiredSite[];
}>;

export class ExpireDueSitesError extends Error {
  public constructor(
    readonly candidates: readonly ExpiredSite[],
    readonly originalError: unknown,
  ) {
    super("Could not expire due sites", { cause: originalError });
    this.name = "ExpireDueSitesError";
  }
}

export type DeploymentRecord = {
  deploymentId: string;
  label: string | null;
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
  retentionPolicy: RetentionPolicy;
};

export type AddDeploymentRecord = DeploymentRecord & {
  siteId: string;
  updatedAt: string;
  expectedActiveDeploymentId: string;
  force: boolean;
  trustedSystemMutation: boolean;
};

export interface SiteRepository {
  list(): SiteSummary[];
  exists(siteId: string): boolean;
  findDetailById(siteId: string): SiteDetail | null;
  findDetailBySlug(slug: string): SiteDetail | null;
  findArtifactCandidateBySlug(slug: string): ArtifactCandidate | null;
  createWithInitialDeployment(
    input: CreateSiteRecord,
    audit: AuditSuccessInput,
  ): SiteDetail;
  addAndActivateDeployment(
    input: AddDeploymentRecord,
    audit: AuditSuccessInput,
  ): DeploymentMutationResult;
  activateDeployment(
    siteId: string,
    deploymentId: string,
    updatedAt: string,
    audit: AuditSuccessInput,
  ): ActiveMutationResult;
  recordArtifactAccess(input: {
    siteId: string;
    expectedDeploymentId: string;
    accessedAt: string;
  }): boolean;
  updateRetention(
    input: {
      siteId: string;
      policy: RetentionPolicy;
      activityAt: string;
    },
    audit: AuditSuccessInput,
  ): ActiveMutationResult;
  restore(
    siteId: string,
    restoredAt: string,
    audit: AuditSuccessInput,
  ): RestoreResult;
  expireDueSites(input: {
    expiredAt: string;
    purgeAfter: string;
    audit: AuditIdentity;
  }): ExpireDueSitesResult;
  listDuePurgeCandidates(now: string): ReadonlyArray<{
    siteId: string;
    expectedPurgeAfter: string;
  }>;
  deleteExpiredIfDue(input: {
    siteId: string;
    expectedPurgeAfter: string;
    now: string;
    audit: AuditSuccessInput;
  }): boolean;
  delete(siteId: string, audit: AuditSuccessInput): DeleteSiteResult;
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

type LifecycleStatus = "active" | "expired";

type RetentionColumns = {
  retention_days: number | null;
  lifecycle_status: LifecycleStatus | null;
  last_activity_at: string | null;
  expires_at: string | null;
  expired_at: string | null;
  purge_after: string | null;
};

type ValidRetentionColumns =
  | {
      retention_days: number | null;
      lifecycle_status: "active";
      last_activity_at: string;
      expires_at: string | null;
      expired_at: null;
      purge_after: null;
    }
  | {
      retention_days: number;
      lifecycle_status: "expired";
      last_activity_at: string;
      expires_at: string;
      expired_at: string;
      purge_after: string;
    };

type SiteRow = RetentionColumns & {
  id: string;
  name: string;
  slug: string;
  is_system: 0 | 1;
  active_deployment_id: string;
  created_at: string;
  updated_at: string;
};

type MutationSiteRow = Pick<
  SiteRow,
  | "id"
  | "is_system"
  | "active_deployment_id"
  | "updated_at"
  | "retention_days"
  | "lifecycle_status"
  | "last_activity_at"
  | "expires_at"
  | "expired_at"
  | "purge_after"
>;

const SITE_COLUMNS = `
  sites.id,
  sites.name,
  sites.slug,
  sites.is_system,
  sites.active_deployment_id,
  sites.created_at,
  sites.updated_at,
  site_retention.retention_days,
  site_retention.lifecycle_status,
  site_retention.last_activity_at,
  site_retention.expires_at,
  site_retention.expired_at,
  site_retention.purge_after
`;

const MUTATION_SITE_COLUMNS = `
  sites.id,
  sites.is_system,
  sites.active_deployment_id,
  sites.updated_at,
  site_retention.retention_days,
  site_retention.lifecycle_status,
  site_retention.last_activity_at,
  site_retention.expires_at,
  site_retention.expired_at,
  site_retention.purge_after
`;

const SQLITE_CONSTRAINT_UNIQUE = "SQLITE_CONSTRAINT_UNIQUE";
const SITES_SLUG_CONSTRAINT = "sites.slug";
const DEPLOYMENT_VERSION_CONSTRAINT =
  "deployments.site_id, deployments.version_number";

export class SqliteSiteRepository implements SiteRepository {
  readonly #database: Database.Database;
  readonly #deploymentRepository: SqliteDeploymentRepository;
  readonly #auditRepository: SqliteAuditRepository;
  readonly #metrics: MetricsObserver;
  readonly #listSitesStatement: Database.Statement<[], SiteRow>;
  readonly #siteExistsStatement: Database.Statement<
    [string],
    { site_exists: 1 }
  >;
  readonly #findSiteByIdStatement: Database.Statement<[string], SiteRow>;
  readonly #findSiteBySlugStatement: Database.Statement<[string], SiteRow>;
  readonly #findMutationSiteStatement: Database.Statement<
    [string],
    MutationSiteRow
  >;
  readonly #findArtifactCandidateBySlugStatement: Database.Statement<
    [string],
    {
      site_id: string;
      active_deployment_id: string;
      lifecycle_status: LifecycleStatus | null;
    }
  >;
  readonly #insertSiteStatement: Database.Statement<
    [string, string, string, number, string, string, string]
  >;
  readonly #insertRetentionStatement: Database.Statement<
    [string, number | null, string, string | null]
  >;
  readonly #insertDeploymentStatement: Database.Statement<
    [
      string,
      string,
      number,
      string | null,
      SourceKind,
      string,
      number,
      number,
      string,
    ]
  >;
  readonly #nextVersionStatement: Database.Statement<
    [string],
    { next_version: number }
  >;
  readonly #activateDeploymentStatement: Database.Statement<
    [string, string, string]
  >;
  readonly #deploymentBelongsToSiteStatement: Database.Statement<
    [string, string],
    { deployment_exists: 1 }
  >;
  readonly #updateActiveRetentionStatement: Database.Statement<
    [number | null, string, string | null, string]
  >;
  readonly #touchRetentionStatement: Database.Statement<
    [string, string | null, string]
  >;
  readonly #listDueExpireSitesStatement: Database.Statement<
    [string],
    { site_id: string; retention_days: number }
  >;
  readonly #expireDueSiteStatement: Database.Statement<
    [string, string, string, string]
  >;
  readonly #listDuePurgeCandidatesStatement: Database.Statement<
    [string],
    { site_id: string; purge_after: string }
  >;
  readonly #findDuePurgeCandidateStatement: Database.Statement<
    [string, string, string],
    { site_id: string }
  >;
  readonly #deleteSiteStatement: Database.Statement<[string]>;
  readonly #updateSiteTimestampStatement: Database.Statement<[string, string]>;
  readonly #listDeploymentKeysStatement: Database.Statement<
    [],
    { site_id: string; deployment_id: string }
  >;

  public constructor(
    database: Database.Database,
    metrics: MetricsObserver = NOOP_METRICS,
    auditWriteObserver?: AuditWriteObserver,
  ) {
    this.#database = database;
    this.#metrics = metrics;
    this.#deploymentRepository = new SqliteDeploymentRepository(database);
    this.#auditRepository = new SqliteAuditRepository(
      database,
      metrics,
      auditWriteObserver,
    );
    this.#listSitesStatement = database.prepare<[], SiteRow>(`
      SELECT ${SITE_COLUMNS}
      FROM sites
      LEFT JOIN site_retention ON site_retention.site_id = sites.id
      ORDER BY sites.updated_at DESC
    `);
    this.#siteExistsStatement = database.prepare<[string], { site_exists: 1 }>(
      "SELECT 1 AS site_exists FROM sites WHERE id = ?",
    );
    this.#findSiteByIdStatement = database.prepare<[string], SiteRow>(`
      SELECT ${SITE_COLUMNS}
      FROM sites
      LEFT JOIN site_retention ON site_retention.site_id = sites.id
      WHERE sites.id = ?
    `);
    this.#findSiteBySlugStatement = database.prepare<[string], SiteRow>(`
      SELECT ${SITE_COLUMNS}
      FROM sites
      LEFT JOIN site_retention ON site_retention.site_id = sites.id
      WHERE sites.slug = ? COLLATE NOCASE
    `);
    this.#findMutationSiteStatement = database.prepare<
      [string],
      MutationSiteRow
    >(`
      SELECT ${MUTATION_SITE_COLUMNS}
      FROM sites
      LEFT JOIN site_retention ON site_retention.site_id = sites.id
      WHERE sites.id = ?
    `);
    this.#findArtifactCandidateBySlugStatement = database.prepare<
      [string],
      {
        site_id: string;
        active_deployment_id: string;
        lifecycle_status: LifecycleStatus | null;
      }
    >(`
      SELECT
        sites.id AS site_id,
        sites.active_deployment_id,
        site_retention.lifecycle_status
      FROM sites
      LEFT JOIN site_retention ON site_retention.site_id = sites.id
      WHERE sites.slug = ? COLLATE NOCASE
    `);
    this.#insertSiteStatement = database.prepare(`
      INSERT INTO sites (
        id, name, slug, is_system, active_deployment_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    this.#insertRetentionStatement = database.prepare(`
      INSERT INTO site_retention (
        site_id, retention_days, lifecycle_status, last_activity_at,
        expires_at, expired_at, purge_after
      ) VALUES (?, ?, 'active', ?, ?, NULL, NULL)
    `);
    this.#insertDeploymentStatement = database.prepare(`
      INSERT INTO deployments (
        id, site_id, version_number, label, source_kind, source_filename,
        file_count, total_bytes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.#nextVersionStatement = database.prepare<
      [string],
      { next_version: number }
    >(`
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
      SELECT 1 AS deployment_exists
      FROM deployments
      WHERE site_id = ? AND id = ?
    `);
    this.#updateActiveRetentionStatement = database.prepare(`
      UPDATE site_retention
      SET
        retention_days = ?,
        lifecycle_status = 'active',
        last_activity_at = ?,
        expires_at = ?,
        expired_at = NULL,
        purge_after = NULL
      WHERE site_id = ?
    `);
    this.#touchRetentionStatement = database.prepare(`
      UPDATE site_retention
      SET last_activity_at = ?, expires_at = ?
      WHERE site_id = ? AND lifecycle_status = 'active'
    `);
    this.#listDueExpireSitesStatement = database.prepare(`
      SELECT site_retention.site_id, site_retention.retention_days
      FROM site_retention
      INNER JOIN sites ON sites.id = site_retention.site_id
      WHERE site_retention.lifecycle_status = 'active'
        AND site_retention.retention_days IS NOT NULL
        AND site_retention.expires_at <= ?
        AND sites.is_system = 0
      ORDER BY site_retention.expires_at, site_retention.site_id
    `);
    this.#expireDueSiteStatement = database.prepare(`
      UPDATE site_retention
      SET lifecycle_status = 'expired', expired_at = ?, purge_after = ?
      WHERE site_id = ?
        AND lifecycle_status = 'active'
        AND retention_days IS NOT NULL
        AND expires_at <= ?
    `);
    this.#listDuePurgeCandidatesStatement = database.prepare(`
      SELECT site_retention.site_id, site_retention.purge_after
      FROM site_retention
      INNER JOIN sites ON sites.id = site_retention.site_id
      WHERE site_retention.lifecycle_status = 'expired'
        AND site_retention.purge_after <= ?
        AND sites.is_system = 0
      ORDER BY site_retention.purge_after, site_retention.site_id
    `);
    this.#findDuePurgeCandidateStatement = database.prepare(`
      SELECT site_retention.site_id
      FROM site_retention
      INNER JOIN sites ON sites.id = site_retention.site_id
      WHERE site_retention.site_id = ?
        AND site_retention.lifecycle_status = 'expired'
        AND site_retention.purge_after = ?
        AND site_retention.purge_after <= ?
        AND sites.is_system = 0
    `);
    this.#deleteSiteStatement = database.prepare(
      "DELETE FROM sites WHERE id = ?",
    );
    this.#updateSiteTimestampStatement = database.prepare(
      "UPDATE sites SET updated_at = ? WHERE id = ?",
    );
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

  public findDetailBySlug(slug: string): SiteDetail | null {
    const site = this.#findSiteBySlugStatement.get(slug);
    if (site === undefined) {
      return null;
    }
    return {
      ...mapSiteRow(site),
      deployments: this.#deploymentRepository.listBySiteId(site.id),
    };
  }

  public findArtifactCandidateBySlug(slug: string): ArtifactCandidate | null {
    const candidate = this.#findArtifactCandidateBySlugStatement.get(slug);
    if (candidate === undefined) {
      return null;
    }
    if (candidate.lifecycle_status === null) {
      throw new Error(
        `Site '${candidate.site_id}' has an invalid or missing retention row`,
      );
    }
    if (candidate.lifecycle_status !== "active") {
      return null;
    }

    return {
      siteId: candidate.site_id,
      activeDeploymentId: candidate.active_deployment_id,
    };
  }

  public createWithInitialDeployment(
    input: CreateSiteRecord,
    audit: AuditSuccessInput,
  ): SiteDetail {
    const preparedAudit = this.#prepareAudit(
      audit,
      input.isSystem ? "system_demo.seeded" : "site.created",
      input.siteId,
    );
    if (
      preparedAudit.input.metadata.deploymentId !== input.deploymentId ||
      preparedAudit.input.metadata.version !== 1 ||
      preparedAudit.input.metadata.isSystem !== input.isSystem
    ) {
      throw new TypeError("Create Audit metadata does not match the mutation");
    }
    try {
      return this.#immediate("createSite", () => {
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

        const policy = retentionPolicySchema.parse(input.retentionPolicy);
        if (input.isSystem && policy.mode !== "forever") {
          throw new TypeError("System sites must use forever retention");
        }
        this.#insertRetentionStatement.run(
          input.siteId,
          policy.mode === "finite" ? policy.days : null,
          input.updatedAt,
          calculateExpiresAt(input.updatedAt, policy),
        );

        this.#auditRepository.insertPreparedSuccess(preparedAudit);

        return this.#requireDetail(input.siteId);
      });
    } catch (error: unknown) {
      if (isUniqueConstraint(error, SITES_SLUG_CONSTRAINT)) {
        throw new SlugConflictError(input.slug);
      }
      throw error;
    }
  }

  public addAndActivateDeployment(
    input: AddDeploymentRecord,
    audit: AuditSuccessInput,
  ): DeploymentMutationResult {
    const preparedAudit = this.#prepareAudit(
      audit,
      input.trustedSystemMutation
        ? "system_demo.updated"
        : "deployment.published",
      input.siteId,
    );
    if (
      preparedAudit.input.metadata.deploymentId !== input.deploymentId ||
      preparedAudit.input.metadata.isSystem !== input.trustedSystemMutation ||
      (preparedAudit.input.action === "deployment.published" &&
        (preparedAudit.input.metadata.expectedActiveDeploymentId !==
          input.expectedActiveDeploymentId ||
          preparedAudit.input.metadata.actualActiveDeploymentId !==
            input.deploymentId))
    ) {
      throw new TypeError("Publish Audit metadata does not match the mutation");
    }
    try {
      return this.#immediate("publishDeployment", () => {
        const site = this.#findMutationSite(input.siteId);
        if (site === null) {
          return { kind: "missing" } as const;
        }
        if (site.lifecycle_status === "expired") {
          return { kind: "expired" } as const;
        }
        if (site.is_system === 1 && !input.trustedSystemMutation) {
          return {
            kind: "system",
            activeDeploymentId: site.active_deployment_id,
          } as const;
        }
        if (
          !input.force &&
          site.active_deployment_id !== input.expectedActiveDeploymentId
        ) {
          return {
            kind: "conflict",
            actualActiveDeploymentId: site.active_deployment_id,
          } as const;
        }

        const nextVersion = this.#nextVersionStatement.get(input.siteId)!;
        this.#insertDeployment(input, nextVersion.next_version);
        const activityAt = latestTimestamp(
          site.last_activity_at,
          input.updatedAt,
        );
        const updatedAt = latestTimestamp(site.updated_at, input.updatedAt);
        this.#activateDeploymentStatement.run(
          input.deploymentId,
          updatedAt,
          input.siteId,
        );
        this.#writeActiveRetention(
          input.siteId,
          retentionPolicyFromRow(site),
          activityAt,
        );
        this.#auditRepository.insertPreparedSuccess(
          preparedAudit,
          JSON.stringify({
            ...preparedAudit.input.metadata,
            version: nextVersion.next_version,
          }),
        );

        return {
          kind: "updated",
          site: this.#requireDetail(input.siteId),
        } as const;
      });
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
    audit: AuditSuccessInput,
  ): ActiveMutationResult {
    const preparedAudit = this.#prepareAudit(
      audit,
      "deployment.rolled_back",
      siteId,
    );
    if (
      preparedAudit.input.metadata.deploymentId !== deploymentId ||
      preparedAudit.input.metadata.actualActiveDeploymentId !== deploymentId
    ) {
      throw new TypeError(
        "Rollback Audit metadata does not match the mutation",
      );
    }
    return this.#immediate("rollbackDeployment", () => {
      const site = this.#findMutationSite(siteId);
      if (site === null) {
        return { kind: "missing" } as const;
      }
      if (site.is_system === 1) {
        return {
          kind: "system",
          activeDeploymentId: site.active_deployment_id,
        } as const;
      }
      if (site.lifecycle_status === "expired") {
        return { kind: "expired" } as const;
      }
      if (
        this.#deploymentBelongsToSiteStatement.get(siteId, deploymentId) ===
        undefined
      ) {
        return { kind: "missing" } as const;
      }

      const activityAt = latestTimestamp(site.last_activity_at, updatedAt);
      const nextUpdatedAt = latestTimestamp(site.updated_at, updatedAt);
      this.#activateDeploymentStatement.run(
        deploymentId,
        nextUpdatedAt,
        siteId,
      );
      this.#writeActiveRetention(
        siteId,
        retentionPolicyFromRow(site),
        activityAt,
      );
      this.#auditRepository.insertPreparedSuccess(
        preparedAudit,
        JSON.stringify({
          ...preparedAudit.input.metadata,
          expectedActiveDeploymentId: site.active_deployment_id,
          actualActiveDeploymentId: deploymentId,
        }),
      );
      return { kind: "updated", site: this.#requireDetail(siteId) } as const;
    });
  }

  public recordArtifactAccess(input: {
    siteId: string;
    expectedDeploymentId: string;
    accessedAt: string;
  }): boolean {
    const accessedAt = utcDateTimeSchema.parse(input.accessedAt);

    return this.#immediate("recordArtifactAccess", () => {
      const site = this.#findMutationSite(input.siteId);
      if (
        site === null ||
        site.lifecycle_status !== "active" ||
        site.active_deployment_id !== input.expectedDeploymentId
      ) {
        return false;
      }

      const activityAt = latestTimestamp(site.last_activity_at, accessedAt);
      const policy = retentionPolicyFromRow(site);
      const result = this.#touchRetentionStatement.run(
        activityAt,
        calculateExpiresAt(activityAt, policy),
        input.siteId,
      );
      return result.changes === 1;
    });
  }

  public updateRetention(
    input: {
      siteId: string;
      policy: RetentionPolicy;
      activityAt: string;
    },
    audit: AuditSuccessInput,
  ): ActiveMutationResult {
    const policy = retentionPolicySchema.parse(input.policy);
    const requestedActivityAt = utcDateTimeSchema.parse(input.activityAt);
    const preparedAudit = this.#prepareAudit(
      audit,
      "retention.changed",
      input.siteId,
    );
    const retentionDays = policy.mode === "finite" ? policy.days : null;
    if (
      preparedAudit.input.metadata.retentionDays !== retentionDays ||
      preparedAudit.input.metadata.isSystem
    ) {
      throw new TypeError(
        "Retention Audit metadata does not match the mutation",
      );
    }
    return this.#immediate("updateRetention", () => {
      const site = this.#findMutationSite(input.siteId);
      if (site === null) {
        return { kind: "missing" } as const;
      }
      if (site.is_system === 1) {
        return {
          kind: "system",
          activeDeploymentId: site.active_deployment_id,
        } as const;
      }
      if (site.lifecycle_status === "expired") {
        return { kind: "expired" } as const;
      }

      const activityAt = latestTimestamp(
        site.last_activity_at,
        requestedActivityAt,
      );
      const updatedAt = latestTimestamp(site.updated_at, requestedActivityAt);
      this.#updateSiteTimestampStatement.run(updatedAt, input.siteId);
      this.#writeActiveRetention(input.siteId, policy, activityAt);
      this.#auditRepository.insertPreparedSuccess(preparedAudit);

      return {
        kind: "updated",
        site: this.#requireDetail(input.siteId),
      } as const;
    });
  }

  public restore(
    siteId: string,
    restoredAt: string,
    audit: AuditSuccessInput,
  ): RestoreResult {
    const preparedAudit = this.#prepareAudit(audit, "site.restored", siteId);
    const requestedRestoreAt = utcDateTimeSchema.parse(restoredAt);

    return this.#immediate("restoreSite", () => {
      const site = this.#findMutationSite(siteId);
      if (site === null) {
        return { kind: "missing" } as const;
      }
      if (site.is_system === 1) {
        return {
          kind: "system",
          activeDeploymentId: site.active_deployment_id,
        } as const;
      }
      if (site.lifecycle_status === "active") {
        return { kind: "active" } as const;
      }
      if (site.purge_after <= requestedRestoreAt) {
        return { kind: "graceElapsed" } as const;
      }
      const activityAt = latestTimestamp(
        site.last_activity_at,
        requestedRestoreAt,
      );
      const updatedAt = latestTimestamp(site.updated_at, requestedRestoreAt);
      this.#updateSiteTimestampStatement.run(updatedAt, siteId);
      this.#writeActiveRetention(
        siteId,
        retentionPolicyFromRow(site),
        activityAt,
      );
      this.#auditRepository.insertPreparedSuccess(
        preparedAudit,
        JSON.stringify({
          ...preparedAudit.input.metadata,
          retentionDays: site.retention_days,
        }),
      );

      return { kind: "restored", site: this.#requireDetail(siteId) } as const;
    });
  }

  public expireDueSites(input: {
    expiredAt: string;
    purgeAfter: string;
    audit: AuditIdentity;
  }): ExpireDueSitesResult {
    const validExpiredAt = utcDateTimeSchema.parse(input.expiredAt);
    const validPurgeAfter = utcDateTimeSchema.parse(input.purgeAfter);
    const candidates = this.#listDueExpireCandidates(validExpiredAt);
    const prepared = candidates.map((candidate) => ({
      siteId: candidate.siteId,
      retentionDays: candidate.retentionDays,
      audit: this.#auditRepository.prepareSuccess({
        ...input.audit,
        action: "site.expired",
        outcome: "succeeded",
        errorCode: null,
        resourceType: "site",
        resourceId: candidate.siteId,
        metadata: {
          siteId: candidate.siteId,
          retentionDays: candidate.retentionDays,
          isSystem: false,
        },
      }),
    }));

    try {
      return this.#immediate("expireDueSites", () => {
        const expiredSites: ExpiredSite[] = [];
        for (const candidate of prepared) {
          const result = this.#expireDueSiteStatement.run(
            validExpiredAt,
            validPurgeAfter,
            candidate.siteId,
            validExpiredAt,
          );
          if (result.changes === 1) {
            this.#auditRepository.insertPreparedSuccess(candidate.audit);
            expiredSites.push({
              siteId: candidate.siteId,
              retentionDays: candidate.retentionDays,
            });
          }
        }
        return { expiredSites };
      });
    } catch (error: unknown) {
      throw new ExpireDueSitesError(candidates, error);
    }
  }

  #listDueExpireCandidates(now: string): ReadonlyArray<{
    siteId: string;
    retentionDays: number;
  }> {
    const validNow = utcDateTimeSchema.parse(now);
    return this.#listDueExpireSitesStatement.all(validNow).map((row) => ({
      siteId: row.site_id,
      retentionDays: row.retention_days,
    }));
  }

  public listDuePurgeCandidates(now: string): ReadonlyArray<{
    siteId: string;
    expectedPurgeAfter: string;
  }> {
    const validNow = utcDateTimeSchema.parse(now);
    return this.#listDuePurgeCandidatesStatement.all(validNow).map((row) => ({
      siteId: row.site_id,
      expectedPurgeAfter: row.purge_after,
    }));
  }

  public deleteExpiredIfDue(input: {
    siteId: string;
    expectedPurgeAfter: string;
    now: string;
    audit: AuditSuccessInput;
  }): boolean {
    const preparedAudit = this.#prepareAudit(
      input.audit,
      "site.purged",
      input.siteId,
    );
    const expectedPurgeAfter = utcDateTimeSchema.parse(
      input.expectedPurgeAfter,
    );
    const now = utcDateTimeSchema.parse(input.now);

    return this.#immediate("purgeSite", () => {
      const candidate = this.#findDuePurgeCandidateStatement.get(
        input.siteId,
        expectedPurgeAfter,
        now,
      );
      if (candidate === undefined) {
        return false;
      }

      const deleted =
        this.#deleteSiteStatement.run(candidate.site_id).changes === 1;
      if (deleted) this.#auditRepository.insertPreparedSuccess(preparedAudit);
      return deleted;
    });
  }

  public delete(siteId: string, audit: AuditSuccessInput): DeleteSiteResult {
    const preparedAudit = this.#prepareAudit(audit, "site.deleted", siteId);
    return this.#immediate("deleteSite", () => {
      const site = this.#findMutationSite(siteId);
      if (site === null) {
        return { kind: "missing" } as const;
      }
      if (site.is_system === 1) {
        return { kind: "system", isSystem: true } as const;
      }

      this.#deleteSiteStatement.run(siteId);
      this.#auditRepository.insertPreparedSuccess(preparedAudit);
      return { kind: "deleted" } as const;
    });
  }

  public listReferencedDeploymentKeys(): ReadonlySet<string> {
    return new Set(
      this.#listDeploymentKeysStatement
        .all()
        .map((row) => deploymentKey(row.site_id, row.deployment_id)),
    );
  }

  #immediate<T>(
    operation: import("../observability/metrics.js").SqliteOperation,
    work: () => T,
  ): T {
    return runObservedImmediateTransaction({
      database: this.#database,
      metrics: this.#metrics,
      operation,
      work,
    });
  }

  #findMutationSite(
    siteId: string,
  ): (MutationSiteRow & ValidRetentionColumns) | null {
    const site = this.#findMutationSiteStatement.get(siteId);
    if (site === undefined) {
      return null;
    }
    assertRetentionInvariant(site);
    return site;
  }

  #writeActiveRetention(
    siteId: string,
    policy: RetentionPolicy,
    activityAt: string,
  ): void {
    const result = this.#updateActiveRetentionStatement.run(
      policy.mode === "finite" ? policy.days : null,
      activityAt,
      calculateExpiresAt(activityAt, policy),
      siteId,
    );
    if (result.changes !== 1) {
      throw new Error(
        `Site '${siteId}' retention row disappeared during mutation`,
      );
    }
  }

  #insertDeployment(
    input: DeploymentRecord & { siteId: string },
    version: number,
  ): void {
    this.#insertDeploymentStatement.run(
      input.deploymentId,
      input.siteId,
      version,
      input.label,
      input.sourceKind,
      input.sourceFilename,
      input.fileCount,
      input.totalBytes,
      input.createdAt,
    );
  }

  #prepareAudit<A extends AuditSuccessInput["action"]>(
    audit: AuditSuccessInput,
    action: A,
    siteId: string,
  ): PreparedAuditSuccess & {
    input: Extract<AuditSuccessInput, { action: A }>;
  } {
    const prepared = this.#auditRepository.prepareSuccess(audit);
    if (prepared.input.action !== action) {
      throw new TypeError(`Expected Audit action '${action}'`);
    }
    if (
      prepared.input.resourceId !== siteId ||
      prepared.input.metadata.siteId !== siteId
    ) {
      throw new TypeError("Audit resource does not match the mutated site");
    }
    return prepared as PreparedAuditSuccess & {
      input: Extract<AuditSuccessInput, { action: A }>;
    };
  }

  #requireDetail(siteId: string): SiteDetail {
    const detail = this.findDetailById(siteId);
    if (detail === null) {
      throw new Error(
        `Site '${siteId}' was not found after a successful write`,
      );
    }
    return detail;
  }
}

function mapSiteRow(row: SiteRow): SiteSummary {
  assertRetentionInvariant(row);

  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    isSystem: row.is_system === 1,
    activeDeploymentId: row.active_deployment_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    retention: retentionPolicyFromRow(row),
    lifecycle: lifecycleFromRow(row),
  };
}

function retentionPolicyFromRow(
  row: Pick<SiteRow, "retention_days">,
): RetentionPolicy {
  return row.retention_days === null
    ? { mode: "forever" }
    : { mode: "finite", days: row.retention_days };
}

function lifecycleFromRow(row: ValidRetentionColumns): SiteLifecycle {
  if (row.lifecycle_status === "active") {
    return {
      status: "active",
      lastActivityAt: row.last_activity_at,
      expiresAt: row.expires_at,
    };
  }

  return {
    status: "expired",
    lastActivityAt: row.last_activity_at,
    expiredAt: row.expired_at,
    purgeAfter: row.purge_after,
  };
}

function assertRetentionInvariant<T extends RetentionColumns & { id: string }>(
  row: T,
): asserts row is T & ValidRetentionColumns {
  const hasBaseFields =
    row.lifecycle_status !== null && row.last_activity_at !== null;
  const hasValidActiveFields =
    row.lifecycle_status === "active" &&
    row.expired_at === null &&
    row.purge_after === null &&
    ((row.retention_days === null && row.expires_at === null) ||
      (row.retention_days !== null && row.expires_at !== null));
  const hasValidExpiredFields =
    row.lifecycle_status === "expired" &&
    row.retention_days !== null &&
    row.expires_at !== null &&
    row.expired_at !== null &&
    row.purge_after !== null;

  if (!hasBaseFields || (!hasValidActiveFields && !hasValidExpiredFields)) {
    throw new Error(`Site '${row.id}' has an invalid or missing retention row`);
  }
}

function latestTimestamp(current: string, requested: string): string {
  const validRequested = utcDateTimeSchema.parse(requested);
  return current >= validRequested ? current : validRequested;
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
