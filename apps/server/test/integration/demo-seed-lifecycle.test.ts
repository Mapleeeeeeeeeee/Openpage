import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  buildDemoZip,
  defaultDemoSourceDirectory,
} from "../../../../scripts/build-demo-zip.js";
import { ensureDemoSite } from "../../../../scripts/demo-seed.js";
import { createApplicationResources } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { FilesystemArtifactReader } from "../../src/storage/artifact-reader.js";

const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations", import.meta.url),
);

describe("Demo seed lifecycle", () => {
  it("publishes changed Demo bytes once and removes only verified legacy Demo sites", async () => {
    const rootDirectory = await mkdtemp(path.join(tmpdir(), "demo-seed-lifecycle-"));
    const dataDirectory = path.join(rootDirectory, "data");
    const sourceDirectory = path.join(rootDirectory, "demo-source");
    const versionOnePath = path.join(rootDirectory, "demo-v1.zip");
    const repeatedVersionOnePath = path.join(rootDirectory, "demo-v1-repeat.zip");
    const versionTwoPath = path.join(rootDirectory, "demo-v2.zip");
    await mkdir(dataDirectory, { recursive: true });
    await cp(defaultDemoSourceDirectory, sourceDirectory, { recursive: true });

    const versionOneBytes = await buildDemoZip(versionOnePath, sourceDirectory);
    expect(await buildDemoZip(repeatedVersionOnePath, sourceDirectory)).toEqual(
      versionOneBytes,
    );
    const changedIndex = `${await readFile(path.join(sourceDirectory, "index.html"), "utf8")}\n<!-- integration-v2 -->\n`;
    await writeFile(path.join(sourceDirectory, "index.html"), changedIndex);
    const versionTwoBytes = await buildDemoZip(versionTwoPath, sourceDirectory);
    expect(versionTwoBytes).not.toEqual(versionOneBytes);

    const config = loadConfig(
      {
        NODE_ENV: "test",
        APP_DATA_DIR: dataDirectory,
        MANAGEMENT_PUBLIC_URL: "http://localhost:3000",
        ARTIFACT_PUBLIC_BASE_URL: "http://127.0.0.1:3001",
      },
      rootDirectory,
    );
    const resources = await createApplicationResources(config, {
      migrationsDirectory,
    });

    try {
      await expect(ensureDemoSite(resources, versionOnePath)).resolves.toEqual({
        action: "created",
        artifactUrl: "http://127.0.0.1:3001/s/demo/",
      });
      const createdDemo = requireSiteBySlug(resources, "demo");
      expect(createdDemo).toMatchObject({
        isSystem: true,
        name: "Publishing capability demo",
      });
      expect(
        resources.queryService.getSite(createdDemo.id).deployments,
      ).toHaveLength(1);

      await expect(
        ensureDemoSite(resources, repeatedVersionOnePath),
      ).resolves.toEqual({
        action: "unchanged",
        artifactUrl: "http://127.0.0.1:3001/s/demo/",
      });
      expect(
        resources.queryService.getSite(createdDemo.id).deployments,
      ).toHaveLength(1);

      await expect(ensureDemoSite(resources, versionTwoPath)).resolves.toEqual({
        action: "updated",
        artifactUrl: "http://127.0.0.1:3001/s/demo/",
      });
      const updatedDemo = resources.queryService.getSite(createdDemo.id);
      expect(updatedDemo).toMatchObject({
        artifactUrl: "http://127.0.0.1:3001/s/demo/",
        isSystem: true,
      });
      expect(updatedDemo.deployments).toHaveLength(2);
      expect(updatedDemo.deployments.map(({ isActive }) => isActive)).toEqual([
        true,
        false,
      ]);

      const activeDemo = resources.queryService.findActiveBySlug("demo");
      expect(activeDemo).not.toBeNull();
      if (activeDemo === null) {
        throw new Error("Expected Demo to have an active deployment");
      }
      const reader = new FilesystemArtifactReader(dataDirectory);
      const artifact = await reader.read(
        activeDemo.siteId,
        activeDemo.activeDeploymentId,
        "",
      );
      expect(artifact).not.toBeNull();
      if (artifact === null) {
        throw new Error("Expected active Demo artifact to be readable");
      }
      await expect(readText(artifact.openStream())).resolves.toContain(
        "<!-- integration-v2 -->",
      );

      const ordinary = await resources.publishingService.createSite({
        name: "User artifact 123",
        slug: "123",
        upload: htmlUpload("123.html", "ordinary site stays"),
      });
      const legacySiteSpecs = [
        ["Legacy single HTML Demo", "demo-single-html"],
        ["Legacy photo Demo", "demo-photo-site"],
        ["Legacy multi-page Demo", "demo-multipage"],
      ] as const;
      const legacySites = await Promise.all(
        legacySiteSpecs.map(async ([name, slug]) => {
          const created = await resources.publishingService.createSite({
            name,
            slug,
            upload: htmlUpload(`${slug}.html`, slug),
          });
          return { id: created.id, expectedSlug: slug };
        }),
      );

      for (const legacy of legacySites) {
        const verified = resources.queryService.getSite(legacy.id);
        expect(verified).toMatchObject({
          id: legacy.id,
          isSystem: false,
          slug: legacy.expectedSlug,
        });
        if (verified.slug !== legacy.expectedSlug) {
          throw new Error(
            `Refusing to delete '${legacy.id}': expected slug '${legacy.expectedSlug}', found '${verified.slug}'`,
          );
        }
        await resources.publishingService.deleteSite(legacy.id);
      }

      expect(resources.queryService.listSites().sites).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: ordinary.id, isSystem: false, slug: "123" }),
          expect.objectContaining({ id: createdDemo.id, isSystem: true, slug: "demo" }),
        ]),
      );
      expect(
        resources.queryService
          .listSites()
          .sites.map(({ slug }) => slug)
          .sort(),
      ).toEqual(["123", "demo"]);
      expect(resources.queryService.getSite(ordinary.id).slug).toBe("123");
      expect(resources.queryService.getSite(createdDemo.id).slug).toBe("demo");
    } finally {
      resources.database.close();
      await rm(rootDirectory, { recursive: true, force: true });
    }
  }, 20_000);
});

function requireSiteBySlug(
  resources: Awaited<ReturnType<typeof createApplicationResources>>,
  slug: string,
) {
  const site = resources.queryService
    .listSites()
    .sites.find((candidate) => candidate.slug === slug);
  if (site === undefined) {
    throw new Error(`Expected site '${slug}'`);
  }
  return site;
}

function htmlUpload(filename: string, content: string) {
  return {
    filename,
    stream: Readable.from([`<!doctype html><p>${content}</p>`]),
  };
}

async function readText(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
