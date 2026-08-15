import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

const DEMO_NAME = "Publishing capability demo";
const DEMO_SLUG = "demo";

type Upload = {
  filename: string;
  stream: NodeJS.ReadableStream;
};

type SiteSummary = {
  artifactUrl: string;
  id: string;
  slug: string;
};

type SiteDetail = {
  deployments: Array<{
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
    createSite(input: {
      name: string;
      slug: string;
      upload: Upload;
    }): Promise<PublishedSite>;
    publishDeployment(siteId: string, upload: Upload): Promise<PublishedSite>;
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
    .sites.find((site) => site.slug === DEMO_SLUG);

  if (existing === undefined) {
    const created = await dependencies.publishingService.createSite({
      name: DEMO_NAME,
      slug: DEMO_SLUG,
      upload: uploadFor(artifactPath, sourceFilename),
    });
    return { action: "created", artifactUrl: created.artifactUrl };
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

  const updated = await dependencies.publishingService.publishDeployment(
    existing.id,
    uploadFor(artifactPath, sourceFilename),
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
