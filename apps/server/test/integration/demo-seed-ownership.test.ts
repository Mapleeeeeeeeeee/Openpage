import { createReadStream } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { createDemoZip } from "../../../../scripts/build-demo-zip.ts";
import { ensureDemoSite } from "../../../../scripts/demo-seed.ts";
import {
  createApplicationResources,
  type ApplicationResources,
} from "../../src/app.js";
import { loadConfig } from "../../src/config.js";

const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations", import.meta.url),
);
const temporaryDirectories = new Set<string>();
const openResources = new Set<ApplicationResources>();

afterEach(async () => {
  for (const resources of openResources) resources.database.close();
  openResources.clear();
  await Promise.all(
    [...temporaryDirectories].map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
  temporaryDirectories.clear();
});

describe("Demo seed ownership", () => {
  it("refuses to adopt a public create that imitates every visible Demo field", async () => {
    const harness = await createHarness("user content");
    const created = await harness.resources.publishingService.createSite({
      name: "Publishing capability demo",
      slug: "demo",
      upload: {
        filename: `demo-site.${"a".repeat(64)}.zip`,
        stream: createReadStream(harness.artifactPath),
      },
    });

    expect(created.isSystem).toBe(false);
    await expect(
      ensureDemoSite(harness.resources, harness.artifactPath),
    ).rejects.toThrow(
      "Refusing to modify existing site with slug 'demo' because it is not the system Demo",
    );

    const persisted = harness.resources.queryService.getSite(created.id);
    expect(persisted.isSystem).toBe(false);
    expect(persisted.deployments).toHaveLength(1);
  });

});

async function createHarness(content: string): Promise<{
  artifactPath: string;
  resources: ApplicationResources;
}> {
  const rootDirectory = await mkdtemp(path.join(tmpdir(), "demo-seed-ownership-"));
  temporaryDirectories.add(rootDirectory);
  const dataDirectory = path.join(rootDirectory, "data");
  const sourceDirectory = path.join(rootDirectory, "source");
  const artifactPath = path.join(rootDirectory, "demo-site.zip");
  await mkdir(dataDirectory, { recursive: true });
  await writeDemoArtifact(sourceDirectory, artifactPath, content);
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
  openResources.add(resources);
  return { artifactPath, resources };
}

async function writeDemoArtifact(
  sourceDirectory: string,
  artifactPath: string,
  content: string,
): Promise<void> {
  await mkdir(sourceDirectory, { recursive: true });
  await writeFile(path.join(sourceDirectory, "index.html"), `<h1>${content}</h1>`);
  await writeFile(artifactPath, await createDemoZip(sourceDirectory));
}
