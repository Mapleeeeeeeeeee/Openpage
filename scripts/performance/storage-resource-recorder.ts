import type { StorageResourceObserver } from "../../apps/server/src/storage/storage-resource-observer.ts";

export class StorageEpochContaminationError extends Error {
  public readonly code = "STORAGE_EPOCH_CONTAMINATED";

  public constructor(currentTemporaryBytes: number) {
    super(
      `STORAGE_EPOCH_CONTAMINATED: cannot reset while ${currentTemporaryBytes} temporary bytes remain`,
    );
    this.name = "StorageEpochContaminationError";
  }
}

export class StorageResourceRecorder implements StorageResourceObserver {
  #currentBytes = 0;
  #epochPeakBytes = 0;

  public temporaryBytesChanged(deltaBytes: number): void {
    const nextBytes = this.#currentBytes + deltaBytes;
    if (!Number.isSafeInteger(nextBytes) || nextBytes < 0)
      throw new Error("Benchmark temporary byte accounting became invalid");
    this.#currentBytes = nextBytes;
    this.#epochPeakBytes = Math.max(this.#epochPeakBytes, nextBytes);
  }

  public resetEpoch(): void {
    if (this.#currentBytes !== 0)
      throw new StorageEpochContaminationError(this.#currentBytes);
    this.#epochPeakBytes = 0;
  }

  public snapshot(): {
    currentTemporaryBytes: number;
    epochPeakTemporaryBytes: number;
  } {
    return {
      currentTemporaryBytes: this.#currentBytes,
      epochPeakTemporaryBytes: this.#epochPeakBytes,
    };
  }
}
