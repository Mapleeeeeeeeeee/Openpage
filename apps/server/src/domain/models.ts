import type { RetentionPolicy } from "@static-html-publishing/contracts";

import type { UploadStream } from "../storage/artifact-storage.js";

export type CreateSiteInput = {
  name?: string;
  slug?: string;
  label?: string;
  retention?: RetentionPolicy;
  upload: UploadStream;
};

export type CreateSystemSiteInput = {
  name: string;
  slug: string;
  upload: UploadStream;
};

export type PublishDeploymentInput = {
  upload: UploadStream;
  label?: string;
  expectedActiveDeploymentId: string;
  force: boolean;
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
