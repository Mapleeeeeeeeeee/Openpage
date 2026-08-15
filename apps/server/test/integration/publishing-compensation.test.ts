import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createApplicationResources } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { SqliteSiteRepository } from "../../src/repositories/site-repository.js";
import { openDatabase } from "../../src/repositories/database.js";
import { PublishingService } from "../../src/services/publishing-service.js";
import { FilesystemArtifactReader } from "../../src/storage/artifact-reader.js";
import {
  type ArtifactStorage,
  FilesystemArtifactStorage,
  type PreparedDeployment,
  type UploadStream,
} from "../../src/storage/artifact-storage.js";

const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations", import.meta.url),
);

describe("publishing compensation", () => {
  it("removes a promoted deployment when its SQLite metadata transaction fails", async () => {
    const rootDirectory = await mkdtemp(
      path.join(tmpdir(), "publishing-compensation-"),
    );
    const dataDirectory = path.join(rootDirectory, "data");
    const database = openDatabase({
      databasePath: path.join(dataDirectory, "metadata.sqlite"),
      migrationsDirectory,
    });

    try {
      const repository = new SqliteSiteRepository(database);
      const storage = new FilesystemArtifactStorage({ dataDirectory });
      const reader = new FilesystemArtifactReader(dataDirectory);
      const siteId = "11111111-1111-4111-8111-111111111111";
      const versionOneId = "22222222-2222-4222-8222-222222222222";
      const versionTwoId = "33333333-3333-4333-8333-333333333333";
      const generatedIds = [siteId, versionOneId, versionTwoId];
      const service = new PublishingService({
        repository,
        storage,
        artifactPublicBaseUrl: "http://127.0.0.1:3001",
        idGenerator: {
          generate: () => {
            const id = generatedIds.shift();
            if (id === undefined) {
              throw new Error("Unexpected ID generation");
            }
            return id;
          },
        },
      });

      const versionOne = await service.createSite({
        name: "Compensation integration",
        slug: "compensation-integration",
        upload: htmlUpload("version-one.html", "v1 remains current"),
      });
      expect(versionOne.deployments).toEqual([
        expect.objectContaining({ id: versionOneId, isActive: true }),
      ]);

      database.exec(`
        CREATE TRIGGER fail_second_deployment_metadata
        BEFORE INSERT ON deployments
        WHEN NEW.site_id = '${siteId}' AND NEW.id = '${versionTwoId}'
        BEGIN
          SELECT RAISE(ABORT, 'forced v2 metadata failure');
        END
      `);

      await expect(
        service.publishDeployment(
          siteId,
          htmlUpload("version-two.html", "v2 must be compensated"),
        ),
      ).rejects.toThrow("forced v2 metadata failure");

      const persisted = repository.findDetailById(siteId);
      expect(persisted).not.toBeNull();
      expect(persisted?.activeDeploymentId).toBe(versionOneId);
      expect(persisted?.deployments).toEqual([
        expect.objectContaining({ id: versionOneId, isActive: true }),
      ]);

      expect(
        await readdir(path.join(dataDirectory, "artifacts", siteId)),
      ).toEqual([versionOneId]);
      expect(await readdir(path.join(dataDirectory, "tmp"))).toEqual([]);

      const active = repository.findArtifactCandidateBySlug(
        "compensation-integration",
      );
      expect(active).not.toBeNull();
      expect(active).toMatchObject({
        siteId,
        activeDeploymentId: versionOneId,
      });
      if (active === null) {
        throw new Error("Expected v1 to remain active");
      }
      const artifact = await reader.read(
        active.siteId,
        active.activeDeploymentId,
        "",
      );
      expect(artifact).not.toBeNull();
      expect(await readText(artifact!.openStream())).toContain("v1 remains current");
    } finally {
      database.close();
      await rm(rootDirectory, { recursive: true, force: true });
    }
  });

  it("removes an orphaned site on restart after deletion metadata succeeds but artifact cleanup fails", async () => {
    const rootDirectory = await mkdtemp(
      path.join(tmpdir(), "publishing-delete-reconciliation-"),
    );
    const dataDirectory = path.join(rootDirectory, "data");
    const config = loadConfig(
      { NODE_ENV: "test", APP_DATA_DIR: dataDirectory },
      rootDirectory,
    );
    const initialResources = await createApplicationResources(config, {
      migrationsDirectory,
    });
    let restartedResources: Awaited<
      ReturnType<typeof createApplicationResources>
    > | null = null;

    try {
      const realStorage = initialResources.storage;
      const service = new PublishingService({
        repository: initialResources.repository,
        storage: new RemoveSiteFailureStorage(realStorage),
        artifactPublicBaseUrl: config.artifactPublicBaseUrl,
        logger: { warn: () => undefined },
      });
      const created = await service.createSite({
        name: "Delete reconciliation integration",
        slug: "delete-reconciliation-integration",
        upload: htmlUpload("delete-reconciliation.html", "orphaned content"),
      });
      const deploymentId = created.activeDeploymentId;
      const artifactDirectory = path.join(
        dataDirectory,
        "artifacts",
        created.id,
      );

      expect((await stat(artifactDirectory)).isDirectory()).toBe(true);
      await expect(service.deleteSite(created.id)).resolves.toBeUndefined();
      expect(initialResources.repository.findDetailById(created.id)).toBeNull();
      expect(
        initialResources.repository.findArtifactCandidateBySlug(
          "delete-reconciliation-integration",
        ),
      ).toBeNull();
      expect((await stat(artifactDirectory)).isDirectory()).toBe(true);

      initialResources.database.close();
      restartedResources = await createApplicationResources(config, {
        migrationsDirectory,
      });

      expect(restartedResources.repository.findDetailById(created.id)).toBeNull();
      expect(
        restartedResources.repository.findArtifactCandidateBySlug(
          "delete-reconciliation-integration",
        ),
      ).toBeNull();
      await expect(stat(artifactDirectory)).rejects.toMatchObject({ code: "ENOENT" });
      const reader = new FilesystemArtifactReader(dataDirectory);
      await expect(reader.read(created.id, deploymentId, "")).resolves.toBeNull();
    } finally {
      if (restartedResources !== null) {
        restartedResources.database.close();
      } else if (initialResources.database.open) {
        initialResources.database.close();
      }
      await rm(rootDirectory, { recursive: true, force: true });
    }
  });
});

class RemoveSiteFailureStorage implements ArtifactStorage {
  constructor(private readonly delegate: ArtifactStorage) {}

  prepareUpload(input: UploadStream): Promise<PreparedDeployment> {
    return this.delegate.prepareUpload(input);
  }

  promote(
    prepared: PreparedDeployment,
    siteId: string,
    deploymentId: string,
  ): Promise<void> {
    return this.delegate.promote(prepared, siteId, deploymentId);
  }

  discard(operationId: string): Promise<void> {
    return this.delegate.discard(operationId);
  }

  removeDeployment(siteId: string, deploymentId: string): Promise<void> {
    return this.delegate.removeDeployment(siteId, deploymentId);
  }

  removeSite(_siteId: string): Promise<void> {
    return Promise.reject(new Error("forced artifact cleanup failure"));
  }

  reconcile(referencedDeployments: ReadonlySet<string>): Promise<void> {
    return this.delegate.reconcile(referencedDeployments);
  }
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
