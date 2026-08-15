import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import type { ArtifactCandidate } from "../repositories/site-repository.js";
import type {
  ArtifactReader,
  ReadArtifact,
} from "../storage/artifact-reader.js";
import { ArtifactAccessService } from "./artifact-access-service.js";

const NOW = new Date("2026-08-15T03:04:05.000Z");
const SITE_ID = "11111111-1111-4111-8111-111111111111";
const DEPLOYMENT_ID = "22222222-2222-4222-8222-222222222222";
const NEXT_DEPLOYMENT_ID = "33333333-3333-4333-8333-333333333333";

describe("ArtifactAccessService", () => {
  it("returns a resolved artifact only after recording access with the injected time", async () => {
    const repository = new AccessRepository();
    const artifact = createArtifact();
    const reader = new ObservableReader(artifact);
    const service = createService(repository, reader);

    const result = await service.resolve("demo", "assets/logo.svg");

    expect(result).toMatchObject({
      contentType: "image/svg+xml; charset=utf-8",
      size: 6,
      etag: '"artifact"',
    });
    expect(repository.lastSuccessfulAccess).toEqual({
      siteId: SITE_ID,
      deploymentId: DEPLOYMENT_ID,
      accessedAt: NOW.toISOString(),
    });
    expect(reader.lastResolvedArtifact).toEqual({
      siteId: SITE_ID,
      deploymentId: DEPLOYMENT_ID,
      rawPath: "assets/logo.svg",
    });
    expect(artifact.streamOpened).toBe(false);
  });

  it("returns null for a missing or expired candidate without reading or recording activity", async () => {
    const repository = new AccessRepository();
    repository.candidate = null;
    const reader = new ObservableReader(createArtifact());
    const service = createService(repository, reader);

    const result = await service.resolve("missing", "index.html");

    expect(result).toBeNull();
    expect(repository.lastSuccessfulAccess).toBeNull();
    expect(reader.lastResolvedArtifact).toBeNull();
  });

  it("returns null when the Reader rejects the path and leaves activity unchanged", async () => {
    const repository = new AccessRepository();
    const reader = new ObservableReader(null);
    const service = createService(repository, reader);

    const result = await service.resolve("demo", "missing.html");

    expect(result).toBeNull();
    expect(repository.lastSuccessfulAccess).toBeNull();
    expect(reader.lastResolvedArtifact?.rawPath).toBe("missing.html");
  });

  it("returns null and keeps the stream closed when the active deployment changes after resolution", async () => {
    const repository = new AccessRepository();
    const artifact = createArtifact();
    const reader = new ObservableReader(artifact, () => {
      repository.currentDeploymentId = NEXT_DEPLOYMENT_ID;
    });
    const service = createService(repository, reader);

    const result = await service.resolve("demo", "index.html");

    expect(result).toBeNull();
    expect(repository.lastSuccessfulAccess).toBeNull();
    expect(repository.currentDeploymentId).toBe(NEXT_DEPLOYMENT_ID);
    expect(artifact.streamOpened).toBe(false);
  });
});

function createService(
  repository: AccessRepository,
  artifactReader: ArtifactReader,
): ArtifactAccessService {
  return new ArtifactAccessService({
    repository,
    artifactReader,
    clock: { now: () => NOW },
  });
}

class AccessRepository {
  candidate: ArtifactCandidate | null = {
    siteId: SITE_ID,
    activeDeploymentId: DEPLOYMENT_ID,
  };
  currentDeploymentId = DEPLOYMENT_ID;
  lastSuccessfulAccess: {
    siteId: string;
    deploymentId: string;
    accessedAt: string;
  } | null = null;

  findArtifactCandidateBySlug(slug: string): ArtifactCandidate | null {
    return slug.toLowerCase() === "demo" ? this.candidate : null;
  }

  recordArtifactAccess(input: {
    siteId: string;
    expectedDeploymentId: string;
    accessedAt: string;
  }): boolean {
    if (
      this.candidate === null ||
      input.siteId !== this.candidate.siteId ||
      input.expectedDeploymentId !== this.currentDeploymentId
    ) {
      return false;
    }
    this.lastSuccessfulAccess = {
      siteId: input.siteId,
      deploymentId: input.expectedDeploymentId,
      accessedAt: input.accessedAt,
    };
    return true;
  }
}

class ObservableReader implements ArtifactReader {
  lastResolvedArtifact: {
    siteId: string;
    deploymentId: string;
    rawPath: string;
  } | null = null;

  public constructor(
    readonly artifact: ReadArtifact | null,
    readonly afterResolve?: () => void,
  ) {}

  async read(
    siteId: string,
    deploymentId: string,
    rawPath: string,
  ): Promise<ReadArtifact | null> {
    this.lastResolvedArtifact = { siteId, deploymentId, rawPath };
    this.afterResolve?.();
    return this.artifact;
  }
}

function createArtifact(): ReadArtifact & { streamOpened: boolean } {
  return {
    streamOpened: false,
    openStream() {
      this.streamOpened = true;
      return Readable.from(["<svg>"]);
    },
    size: 6,
    mtimeMs: 0,
    contentType: "image/svg+xml; charset=utf-8",
    etag: '"artifact"',
  };
}
