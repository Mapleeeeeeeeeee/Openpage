import type { ErrorCode } from "@static-html-publishing/contracts";

export type DomainErrorDetails = Record<string, string | number>;

export class DomainError extends Error {
  public constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: DomainErrorDetails = {},
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export class SlugConflictDomainError extends DomainError {
  public constructor(slug: string) {
    super("SLUG_CONFLICT", `A site with slug '${slug}' already exists`, {
      slug,
    });
    this.name = "SlugConflictDomainError";
  }
}

export class SiteNotFoundError extends DomainError {
  public constructor(siteId: string) {
    super("SITE_NOT_FOUND", `Site '${siteId}' was not found`, { siteId });
    this.name = "SiteNotFoundError";
  }
}

export class SiteExpiredError extends DomainError {
  public constructor(siteId: string) {
    super("SITE_EXPIRED", `Site '${siteId}' is expired`, { siteId });
    this.name = "SiteExpiredError";
  }
}

export class SiteNotExpiredError extends DomainError {
  public constructor(siteId: string) {
    super("SITE_NOT_EXPIRED", `Site '${siteId}' is not expired`, { siteId });
    this.name = "SiteNotExpiredError";
  }
}

export class SystemSiteImmutableError extends DomainError {
  public constructor(siteId: string) {
    super(
      "SYSTEM_SITE_IMMUTABLE",
      `System site '${siteId}' cannot be changed`,
      {
        siteId,
      },
    );
    this.name = "SystemSiteImmutableError";
  }
}

export class DeploymentNotFoundError extends DomainError {
  public constructor(siteId: string, deploymentId: string) {
    super(
      "DEPLOYMENT_NOT_FOUND",
      `Deployment '${deploymentId}' was not found for site '${siteId}'`,
      { siteId, deploymentId },
    );
    this.name = "DeploymentNotFoundError";
  }
}

export class InvalidArtifactError extends DomainError {
  public constructor(message: string) {
    super("INVALID_ARTIFACT", message);
    this.name = "InvalidArtifactError";
  }
}

export class LimitExceededError extends DomainError {
  public constructor(message: string, details?: DomainErrorDetails) {
    super("LIMIT_EXCEEDED", message, details);
    this.name = "LimitExceededError";
  }
}

export class StaleDeploymentError extends DomainError {
  public constructor(
    siteId: string,
    expectedActiveDeploymentId: string,
    actualActiveDeploymentId: string,
  ) {
    super(
      "STALE_DEPLOYMENT",
      `Site '${siteId}' has changed since the deployment started`,
      { expectedActiveDeploymentId, actualActiveDeploymentId },
    );
    this.name = "StaleDeploymentError";
  }
}
