import { performance } from "node:perf_hooks";

import type {
  MetricsObserver,
  MetricsOutcome,
  StorageOperation,
} from "../observability/metrics.js";
import {
  ArtifactStorageError,
  type ArtifactStorage,
  type PreparedDeployment,
  type UploadStream,
} from "./artifact-storage.js";

export class ObservedArtifactStorage implements ArtifactStorage {
  public constructor(
    private readonly delegate: ArtifactStorage,
    private readonly metrics: MetricsObserver,
    private readonly nowMilliseconds: () => number = () => performance.now(),
  ) {}

  public async prepareUpload(input: UploadStream): Promise<PreparedDeployment> {
    const prepared = await this.#observe(
      "prepare",
      async () => await this.delegate.prepareUpload(input),
    );
    this.metrics.publishUploadAccepted(
      prepared.sourceKind,
      prepared.totalBytes,
    );
    return prepared;
  }

  public async promote(
    prepared: PreparedDeployment,
    siteId: string,
    deploymentId: string,
  ): Promise<void> {
    await this.#observe(
      "promote",
      async () => await this.delegate.promote(prepared, siteId, deploymentId),
    );
  }

  public async discard(operationId: string): Promise<void> {
    await this.#observe(
      "discard",
      async () => await this.delegate.discard(operationId),
    );
  }

  public async removeDeployment(
    siteId: string,
    deploymentId: string,
  ): Promise<void> {
    await this.#observe(
      "remove",
      async () => await this.delegate.removeDeployment(siteId, deploymentId),
    );
  }

  public async removeSite(siteId: string): Promise<void> {
    await this.#observe(
      "remove",
      async () => await this.delegate.removeSite(siteId),
    );
  }

  public async reconcile(
    referencedDeployments: ReadonlySet<string>,
  ): Promise<void> {
    await this.#observe(
      "reconcile",
      async () => await this.delegate.reconcile(referencedDeployments),
    );
  }

  async #observe<T>(
    operation: StorageOperation,
    work: () => Promise<T>,
  ): Promise<T> {
    const startedAt = this.nowMilliseconds();
    try {
      const result = await work();
      this.#complete(operation, "succeeded", startedAt);
      return result;
    } catch (error: unknown) {
      this.#complete(operation, storageOutcome(error), startedAt);
      throw error;
    }
  }

  #complete(
    operation: StorageOperation,
    outcome: MetricsOutcome,
    startedAt: number,
  ): void {
    this.metrics.storageCompleted({
      operation,
      outcome,
      durationSeconds: Math.max(0, this.nowMilliseconds() - startedAt) / 1_000,
    });
  }
}

function storageOutcome(error: unknown): MetricsOutcome {
  return error instanceof ArtifactStorageError ? "rejected" : "failed";
}
