import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { createApplication, type ApplicationPaths } from "./app.js";
import { loadConfig } from "./config.js";

const temporaryDirectories: string[] = [];
const migrationsDirectory = fileURLToPath(
  new URL("../../../migrations", import.meta.url),
);

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("runtime composition", () => {
  it("serves health, the production SPA, and artifact content", async () => {
    const fixture = await createFixture();
    const application = await createApplication(fixture.config, fixture.paths);
    try {
      const site = await application.publishingService.createSite({
        name: "Runtime fixture",
        slug: "runtime-fixture",
        upload: {
          filename: "index.html",
          stream: Readable.from("<h1>runtime marker</h1>"),
        },
      });

      const health = await application.managementServer.inject({ method: "GET", url: "/health" });
      const dashboard = await application.managementServer.inject({ method: "GET", url: "/" });
      const detailRoute = await application.managementServer.inject({
        method: "GET",
        url: `/sites/${site.id}`,
      });
      const artifact = await application.artifactServer.inject({
        method: "GET",
        url: "/s/runtime-fixture/",
      });

      expect(health.statusCode).toBe(200);
      expect(dashboard.body).toContain("dashboard marker");
      expect(detailRoute.body).toContain("dashboard marker");
      expect(artifact.body).toContain("runtime marker");
    } finally {
      await application.close();
    }
  });

  it("keeps metadata and artifacts after the application is recreated", async () => {
    const fixture = await createFixture();
    const firstApplication = await createApplication(fixture.config, fixture.paths);
    const site = await firstApplication.publishingService.createSite({
      name: "Persistent fixture",
      slug: "persistent-fixture",
      upload: {
        filename: "index.html",
        stream: Readable.from("<h1>persistent marker</h1>"),
      },
    });
    await firstApplication.close();

    const restartedApplication = await createApplication(fixture.config, fixture.paths);
    try {
      expect(restartedApplication.queryService.getSite(site.id).slug).toBe(
        "persistent-fixture",
      );
      const artifact = await restartedApplication.artifactServer.inject({
        method: "GET",
        url: "/s/persistent-fixture/",
      });
      expect(artifact.statusCode).toBe(200);
      expect(artifact.body).toContain("persistent marker");
    } finally {
      await restartedApplication.close();
    }
  });
});

async function createFixture(): Promise<{
  config: ReturnType<typeof loadConfig>;
  paths: ApplicationPaths;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-composition-"));
  temporaryDirectories.push(root);
  const webDistributionDirectory = path.join(root, "web-dist");
  await mkdir(webDistributionDirectory, { recursive: true });
  await writeFile(
    path.join(webDistributionDirectory, "index.html"),
    "<!doctype html><p>dashboard marker</p>",
  );

  return {
    config: loadConfig(
      {
        NODE_ENV: "production",
        APP_DATA_DIR: path.join(root, "data"),
      },
      root,
    ),
    paths: { migrationsDirectory, webDistributionDirectory },
  };
}
