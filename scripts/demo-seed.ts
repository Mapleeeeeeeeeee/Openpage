import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

import {
  DEMO_SITE_IDENTITY,
  isOwnedDemoSite,
} from "@static-html-publishing/contracts";

type Upload = {
  filename: string;
  stream: NodeJS.ReadableStream;
};

type SiteSummary = {
  artifactUrl: string;
  id: string;
  isSystem: boolean;
  name: string;
  slug: string;
};

type SiteDetail = {
  deployments: Array<{
    id: string;
    isActive: boolean;
    sourceFilename: string;
  }>;
};

type PublishedSite = {
  artifactUrl: string;
};

export type DemoSeedDependencies = {
  queryService: {
    listSites(): { sites: SiteSummary[] };
    getSite(siteId: string): SiteDetail;
  };
  publishingService: {
    createSystemSite(input: {
      name: string;
      slug: string;
      upload: Upload;
    }): Promise<PublishedSite>;
    publishSystemDeployment(
      siteId: string,
      input: { upload: Upload; expectedActiveDeploymentId: string },
    ): Promise<PublishedSite>;
  };
};

export type DemoSeedResult = {
  action: "created" | "unchanged" | "updated";
  artifactUrl: string;
};

export async function ensureDemoSite(
  dependencies: DemoSeedDependencies,
  artifactPath: string,
): Promise<DemoSeedResult> {
  const fingerprint = await sha256File(artifactPath);
  const sourceFilename = `demo-site.${fingerprint}.zip`;
  const existing = dependencies.queryService
    .listSites()
    .sites.find((site) => site.slug === DEMO_SITE_IDENTITY.slug);

  if (existing === undefined) {
    const created = await dependencies.publishingService.createSystemSite({
      name: DEMO_SITE_IDENTITY.name,
      slug: DEMO_SITE_IDENTITY.slug,
      upload: uploadFor(artifactPath, sourceFilename),
    });
    return { action: "created", artifactUrl: created.artifactUrl };
  }

  if (!isOwnedDemoSite(existing)) {
    throw new Error(
      `Refusing to modify existing site with slug '${DEMO_SITE_IDENTITY.slug}' because it is not the system Demo`,
    );
  }

  const detail = dependencies.queryService.getSite(existing.id);
  const activeDeployment = detail.deployments.find(
    (deployment) => deployment.isActive,
  );
  if (activeDeployment === undefined) {
    throw new Error(`Demo site '${existing.id}' has no active deployment`);
  }

  if (activeDeployment.sourceFilename === sourceFilename) {
    return { action: "unchanged", artifactUrl: existing.artifactUrl };
  }

  const updated = await dependencies.publishingService.publishSystemDeployment(
    existing.id,
    {
      upload: uploadFor(artifactPath, sourceFilename),
      expectedActiveDeploymentId: activeDeployment.id,
    },
  );
  return { action: "updated", artifactUrl: updated.artifactUrl };
}

function uploadFor(artifactPath: string, sourceFilename: string): Upload {
  return {
    filename: sourceFilename,
    stream: createReadStream(artifactPath),
  };
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}
