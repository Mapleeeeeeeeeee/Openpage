import type { UploadStream } from "../storage/artifact-storage.js";

export type CreateSiteInput = {
  name: string;
  slug: string;
  upload: UploadStream;
};

export type ServiceClock = {
  now(): Date;
};

export type IdGenerator = {
  generate(): string;
};

export type ServiceLogger = {
  warn(message: string, error: unknown): void;
};
