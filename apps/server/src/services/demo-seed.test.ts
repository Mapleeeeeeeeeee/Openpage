import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEMO_SITE_IDENTITY } from "@static-html-publishing/contracts";

import {
  ensureDemoSite,
  type DemoSeedDependencies,
} from "../../../../scripts/demo-seed.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("ensureDemoSite", () => {
  it("creates the reserved demo site from fingerprinted ZIP metadata", async () => {
    const artifact = await createArtifact("demo-v1");
    const dependencies = mockDependencies();

    const result = await ensureDemoSite(dependencies, artifact.path);

    expect(result).toEqual({
      action: "created",
      artifactUrl: "http://artifact.test/s/demo/",
    });
    expect(
      dependencies.publishingService.createSystemSite,
    ).toHaveBeenCalledOnce();
    expect(
      dependencies.publishingService.createSystemSite,
    ).toHaveBeenCalledWith({
      name: "Publishing capability demo",
      slug: "demo",
      upload: expect.objectContaining({
        filename:
          "demo-site.d1c24bdcdf9427fa685404fc161aea3a0f59b2df5787bd4411398464f7e63116.zip",
      }),
    });
    const input = vi.mocked(dependencies.publishingService.createSystemSite)
      .mock.calls[0]?.[0];
    await expect(readStream(input?.upload.stream)).resolves.toEqual("demo-v1");
    expect(
      dependencies.publishingService.publishSystemDeployment,
    ).not.toHaveBeenCalled();
  });

  it("does not publish when the active deployment fingerprint is unchanged", async () => {
    const artifact = await createArtifact("same-content");
    const dependencies = mockDependencies({
      existingSourceFilename:
        "demo-site.cae1b3faaa5e4ac7c3306bd164b36dcfdff98294b8024c9c949639b4c480bf6b.zip",
    });

    const result = await ensureDemoSite(dependencies, artifact.path);

    expect(result).toEqual({
      action: "unchanged",
      artifactUrl: "http://artifact.test/s/demo/",
    });
    expect(dependencies.queryService.getSite).toHaveBeenCalledWith("demo-id");
    expect(
      dependencies.publishingService.createSystemSite,
    ).not.toHaveBeenCalled();
    expect(
      dependencies.publishingService.publishSystemDeployment,
    ).not.toHaveBeenCalled();
  });

  it("publishes a new deployment at the same URL when content changes", async () => {
    const artifact = await createArtifact("demo-v2");
    const dependencies = mockDependencies({
      existingSourceFilename: `demo-site.${"0".repeat(64)}.zip`,
    });

    const result = await ensureDemoSite(dependencies, artifact.path);

    expect(result).toEqual({
      action: "updated",
      artifactUrl: "http://artifact.test/s/demo/",
    });
    expect(
      dependencies.publishingService.publishSystemDeployment,
    ).toHaveBeenCalledWith(
      "demo-id",
      expect.objectContaining({
        expectedActiveDeploymentId: "demo-deployment-id",
        upload: expect.objectContaining({
          filename:
            "demo-site.79f9cb12c157c3fa3295f4efb7e1f05ddd74e94d3fd3992f3341efee558fa035.zip",
        }),
      }),
    );
    const input = vi.mocked(
      dependencies.publishingService.publishSystemDeployment,
    ).mock.calls[0]?.[1];
    await expect(readStream(input?.upload.stream)).resolves.toEqual("demo-v2");
    expect(
      dependencies.publishingService.createSystemSite,
    ).not.toHaveBeenCalled();
  });

  it("refuses a system record that does not match the Demo identity", async () => {
    const artifact = await createArtifact("seed-content");
    const dependencies = mockDependencies({
      existingName: "Team demo",
      existingSourceFilename: `demo-site.${"0".repeat(64)}.zip`,
    });

    await expect(ensureDemoSite(dependencies, artifact.path)).rejects.toThrow(
      "Refusing to modify existing site with slug 'demo' because it is not the system Demo",
    );
    expect(dependencies.queryService.getSite).not.toHaveBeenCalled();
    expect(
      dependencies.publishingService.publishSystemDeployment,
    ).not.toHaveBeenCalled();
  });

  it("refuses a canonical-looking user site even with fingerprint-shaped upload metadata", async () => {
    const artifact = await createArtifact("seed-content");
    const dependencies = mockDependencies({
      existingName: DEMO_SITE_IDENTITY.name,
      existingSourceFilename: `demo-site.${"a".repeat(64)}.zip`,
      existingIsSystem: false,
    });

    await expect(ensureDemoSite(dependencies, artifact.path)).rejects.toThrow(
      "Refusing to modify existing site with slug 'demo' because it is not the system Demo",
    );
    expect(dependencies.queryService.getSite).not.toHaveBeenCalled();
    expect(
      dependencies.publishingService.publishSystemDeployment,
    ).not.toHaveBeenCalled();
  });

  it("fails explicitly when an existing demo site has no active deployment", async () => {
    const artifact = await createArtifact("demo");
    const dependencies = mockDependencies({ existingSourceFilename: null });

    await expect(ensureDemoSite(dependencies, artifact.path)).rejects.toThrow(
      "Demo site 'demo-id' has no active deployment",
    );
    expect(
      dependencies.publishingService.publishSystemDeployment,
    ).not.toHaveBeenCalled();
  });
});

async function createArtifact(content: string): Promise<{ path: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "demo-seed-"));
  temporaryDirectories.push(directory);
  const artifactPath = path.join(directory, "demo-site.zip");
  await writeFile(artifactPath, content);
  return { path: artifactPath };
}

function mockDependencies(options?: {
  existingIsSystem?: boolean;
  existingName?: string;
  existingSourceFilename?: string | null;
}): DemoSeedDependencies {
  const hasExistingSite = options?.existingSourceFilename !== undefined;
  return {
    queryService: {
      listSites: vi.fn(() => ({
        sites: hasExistingSite
          ? [
              {
                artifactUrl: "http://artifact.test/s/demo/",
                id: "demo-id",
                isSystem: options?.existingIsSystem ?? true,
                name: options?.existingName ?? DEMO_SITE_IDENTITY.name,
                slug: "demo",
              },
            ]
          : [],
      })),
      getSite: vi.fn(() => ({
        deployments:
          options?.existingSourceFilename === null
            ? []
            : [
                {
                  id: "demo-deployment-id",
                  isActive: true,
                  sourceFilename:
                    options?.existingSourceFilename ?? "unused.zip",
                },
              ],
      })),
    },
    publishingService: {
      createSystemSite: vi.fn(async () => ({
        artifactUrl: "http://artifact.test/s/demo/",
      })),
      publishSystemDeployment: vi.fn(async () => ({
        artifactUrl: "http://artifact.test/s/demo/",
      })),
    },
  };
}

async function readStream(
  stream: NodeJS.ReadableStream | undefined,
): Promise<string> {
  if (stream === undefined) {
    throw new Error("Expected upload stream");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
