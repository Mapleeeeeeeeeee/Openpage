import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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
  it("creates once, skips unchanged bytes, updates changed bytes, and serves the active Demo", async () => {
    const rootDirectory = await mkdtemp(
      path.join(tmpdir(), "demo-seed-lifecycle-"),
    );
    const dataDirectory = path.join(rootDirectory, "data");
    const sourceDirectory = path.join(rootDirectory, "demo-source");
    const versionOnePath = path.join(rootDirectory, "demo-v1.zip");
    const repeatedVersionOnePath = path.join(
      rootDirectory,
      "demo-v1-repeat.zip",
    );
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
      ).toEqual([expect.objectContaining({ label: "Initial deployment" })]);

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
      expect(updatedDemo.deployments.map(({ label }) => label)).toEqual([
        "Deployment 2",
        "Initial deployment",
      ]);
      expect(updatedDemo.deployments.map(({ isActive }) => isActive)).toEqual([
        true,
        false,
      ]);

      const activeDemo =
        resources.repository.findArtifactCandidateBySlug("demo");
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
      expect(resources.queryService.getSite(createdDemo.id).slug).toBe("demo");
      expect(
        resources.database
          .prepare(
            `SELECT action, actor_type, outcome, resource_id
             FROM audit_events
             WHERE resource_id = ?
             ORDER BY occurred_at, rowid`,
          )
          .all(createdDemo.id),
      ).toEqual([
        {
          action: "system_demo.seeded",
          actor_type: "system",
          outcome: "succeeded",
          resource_id: createdDemo.id,
        },
        {
          action: "system_demo.updated",
          actor_type: "system",
          outcome: "succeeded",
          resource_id: createdDemo.id,
        },
      ]);
    } finally {
      resources.database.close();
      await rm(rootDirectory, { recursive: true, force: true });
    }
    // Building three ZIPs can exceed 20s when parallel CI gates contend for CPU and I/O.
  }, 60_000);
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

async function readText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
