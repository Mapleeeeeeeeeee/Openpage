import type { ServiceClock } from "../domain/models.js";
import type { SiteRepository } from "../repositories/site-repository.js";
import type {
  ArtifactReader,
  ReadArtifact,
} from "../storage/artifact-reader.js";

export type ArtifactAccessServiceOptions = {
  repository: Pick<
    SiteRepository,
    "findArtifactCandidateBySlug" | "recordArtifactAccess"
  >;
  artifactReader: ArtifactReader;
  clock: ServiceClock;
};

/**
 * Resolves an artifact and atomically records the access before allowing the
 * caller to expose it. The returned stream remains lazy so HEAD requests and
 * rejected races never open the file.
 */
export class ArtifactAccessService {
  readonly #repository: ArtifactAccessServiceOptions["repository"];
  readonly #artifactReader: ArtifactReader;
  readonly #clock: ServiceClock;

  public constructor(options: ArtifactAccessServiceOptions) {
    this.#repository = options.repository;
    this.#artifactReader = options.artifactReader;
    this.#clock = options.clock;
  }

  public async resolve(
    slug: string,
    rawArtifactPath: string,
  ): Promise<ReadArtifact | null> {
    const candidate = this.#repository.findArtifactCandidateBySlug(slug);
    if (candidate === null) {
      return null;
    }

    const artifact = await this.#artifactReader.read(
      candidate.siteId,
      candidate.activeDeploymentId,
      rawArtifactPath,
    );
    if (artifact === null) {
      return null;
    }

    const accessRecorded = this.#repository.recordArtifactAccess({
      siteId: candidate.siteId,
      expectedDeploymentId: candidate.activeDeploymentId,
      accessedAt: this.#clock.now().toISOString(),
    });
    return accessRecorded ? artifact : null;
  }
}
