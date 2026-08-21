export interface StorageResourceObserver {
  temporaryBytesChanged(deltaBytes: number): void;
}

export const NOOP_STORAGE_RESOURCE_OBSERVER: StorageResourceObserver =
  Object.freeze({
    temporaryBytesChanged(_deltaBytes: number): void {},
  });
