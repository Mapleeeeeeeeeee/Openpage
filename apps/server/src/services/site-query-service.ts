import {
  deploymentLabelResponseSchema,
  siteNameResponseSchema,
  type DeploymentResponse,
  type SiteDetailResponse,
  type SiteListResponse,
  type SiteSummaryResponse,
} from "@static-html-publishing/contracts";

import { SiteNotFoundError } from "../domain/errors.js";
import type {
  SiteDetail,
  SiteRepository,
  SiteSummary,
} from "../repositories/site-repository.js";
import type { Deployment } from "../repositories/deployment-repository.js";

export class SiteQueryService {
  readonly #repository: SiteRepository;
  readonly #artifactPublicBaseUrl: string;

  public constructor(
    repository: SiteRepository,
    artifactPublicBaseUrl: string,
  ) {
    this.#repository = repository;
    this.#artifactPublicBaseUrl = artifactPublicBaseUrl.replace(/\/$/u, "");
  }

  public listSites(): SiteListResponse {
    return {
      sites: this.#repository.list().map((site) => this.mapSummary(site)),
    };
  }

  public getSite(siteId: string): SiteDetailResponse {
    const site = this.#repository.findDetailById(siteId);
    if (site === null) {
      throw new SiteNotFoundError(siteId);
    }
    return this.mapDetail(site);
  }

  public getSiteBySlug(slug: string): SiteDetailResponse {
    const site = this.#repository.findDetailBySlug(slug);
    if (site === null) {
      throw new SiteNotFoundError(slug);
    }
    return this.mapDetail(site);
  }

  public mapDetail(site: SiteDetail): SiteDetailResponse {
    return {
      ...this.mapSummary(site),
      deployments: site.deployments.map(mapDeployment),
    };
  }

  public mapSummary(site: SiteSummary): SiteSummaryResponse {
    return {
      ...site,
      name: siteNameResponseSchema.parse(site.name),
      artifactUrl: `${this.#artifactPublicBaseUrl}/s/${encodeURIComponent(site.slug)}/`,
    };
  }
}

function mapDeployment(deployment: Deployment): DeploymentResponse {
  return {
    id: deployment.id,
    versionNumber: deployment.versionNumber,
    label: deploymentLabelResponseSchema.parse(deployment.label),
    sourceKind: deployment.sourceKind,
    sourceFilename: deployment.sourceFilename,
    fileCount: deployment.fileCount,
    totalBytes: deployment.totalBytes,
    createdAt: deployment.createdAt,
    isActive: deployment.isActive,
  };
}
