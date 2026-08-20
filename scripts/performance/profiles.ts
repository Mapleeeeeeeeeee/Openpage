export const MIB = 1_048_576;

export type ProfileName = "quick" | "full";
export type WorkloadKind =
  "deploy" | "artifact-read" | "retention-sweep" | "read-soak";

export type DeployParameters = {
  artifact:
    | {
        kind: "html";
        sourceBytes: 1_048_576 | 26_214_400;
        expandedBytes: 1_048_576 | 26_214_400;
        fileCount: 1;
      }
    | {
        kind: "zip";
        sourceBytes: 26_214_400;
        expandedBytes: 104_857_600;
        fileCount: 100;
      }
    | {
        kind: "directory";
        sourceBytes: 10_240 | 102_400 | 1_024_000;
        expandedBytes: 10_240 | 102_400 | 1_024_000;
        fileCount: 10 | 100 | 1_000;
      };
  concurrency: 1 | 2 | 4;
};

export type ArtifactReadParameters = {
  artifactBytes: 1_048_576;
  concurrency: 1 | 10 | 50;
  getPerBatch: 9;
  headPerBatch: 1;
  measuredSeconds: 30 | null;
};

export type RetentionParameters = {
  siteCount: 100 | 1_000 | 10_000;
  activeDueExpirePercent: 50;
  expiredDuePurgePercent: 25;
  activeNotDuePercent: 25;
  cloneTemplatePerSample: true;
};

export type ReadSoakParameters = {
  artifactBytes: 1_048_576;
  concurrency: 50;
  getPerBatch: 9;
  headPerBatch: 1;
  measuredSeconds: 300;
};

export type WorkloadParametersByKind = {
  deploy: DeployParameters;
  "artifact-read": ArtifactReadParameters;
  "retention-sweep": RetentionParameters;
  "read-soak": ReadSoakParameters;
};

export type WorkloadDefinition<K extends WorkloadKind = WorkloadKind> = {
  id: ProfileWorkloadId;
  kind: K;
  parameters: WorkloadParametersByKind[K];
  warmup:
    | { kind: "samples"; value: number }
    | { kind: "duration"; milliseconds: 5_000 };
  requiredSamples: number;
};

export type PerformanceProfile = {
  name: ProfileName;
  version: 1;
  identity: string;
  overridden: boolean;
  commandTimeoutMs: number;
  workloads: readonly WorkloadDefinition[];
};

export type ProfileWorkloadId =
  | "quick.deploy.html-1m.c1"
  | "quick.deploy.html-1m.c2"
  | "quick.deploy.html-1m.c4"
  | "quick.read.c1"
  | "quick.read.c10"
  | "quick.read.c50"
  | "quick.retention.100"
  | "quick.retention.1000"
  | "full.deploy.html-1m.c1"
  | "full.deploy.html-1m.c2"
  | "full.deploy.html-1m.c4"
  | "full.deploy.html-25m.c1"
  | "full.deploy.zip-25m-expanded-100m.c1"
  | "full.deploy.dir-10.c1"
  | "full.deploy.dir-100.c1"
  | "full.deploy.dir-100.c2"
  | "full.deploy.dir-100.c4"
  | "full.deploy.dir-1000.c1"
  | "full.read.c1"
  | "full.read.c10"
  | "full.read.c50"
  | "full.retention.100"
  | "full.retention.1000"
  | "full.retention.10000"
  | "full.soak.c50";

const html = (bytes: 1_048_576 | 26_214_400) =>
  ({
    kind: "html",
    sourceBytes: bytes,
    expandedBytes: bytes,
    fileCount: 1,
  }) as const;
const directory = (fileCount: 10 | 100 | 1_000) => {
  const bytes = (fileCount * 1_024) as 10_240 | 102_400 | 1_024_000;
  return {
    kind: "directory",
    sourceBytes: bytes,
    expandedBytes: bytes,
    fileCount,
  } as const;
};
const zip = {
  kind: "zip",
  sourceBytes: 26_214_400,
  expandedBytes: 104_857_600,
  fileCount: 100,
} as const;
const read = (concurrency: 1 | 10 | 50, measuredSeconds: 30 | null) =>
  ({
    artifactBytes: MIB,
    concurrency,
    getPerBatch: 9,
    headPerBatch: 1,
    measuredSeconds,
  }) as const;
const retention = (siteCount: 100 | 1_000 | 10_000) =>
  ({
    siteCount,
    activeDueExpirePercent: 50,
    expiredDuePurgePercent: 25,
    activeNotDuePercent: 25,
    cloneTemplatePerSample: true,
  }) as const;

export const QUICK_PROFILE: PerformanceProfile = {
  name: "quick",
  version: 1,
  identity: "quick-v1",
  overridden: false,
  commandTimeoutMs: 1_200_000,
  workloads: [
    {
      id: "quick.deploy.html-1m.c1",
      kind: "deploy",
      parameters: { artifact: html(MIB), concurrency: 1 },
      warmup: { kind: "samples", value: 1 },
      requiredSamples: 5,
    },
    {
      id: "quick.deploy.html-1m.c2",
      kind: "deploy",
      parameters: { artifact: html(MIB), concurrency: 2 },
      warmup: { kind: "samples", value: 1 },
      requiredSamples: 5,
    },
    {
      id: "quick.deploy.html-1m.c4",
      kind: "deploy",
      parameters: { artifact: html(MIB), concurrency: 4 },
      warmup: { kind: "samples", value: 1 },
      requiredSamples: 5,
    },
    {
      id: "quick.read.c1",
      kind: "artifact-read",
      parameters: read(1, null),
      warmup: { kind: "samples", value: 20 },
      requiredSamples: 200,
    },
    {
      id: "quick.read.c10",
      kind: "artifact-read",
      parameters: read(10, null),
      warmup: { kind: "samples", value: 20 },
      requiredSamples: 200,
    },
    {
      id: "quick.read.c50",
      kind: "artifact-read",
      parameters: read(50, null),
      warmup: { kind: "samples", value: 20 },
      requiredSamples: 200,
    },
    {
      id: "quick.retention.100",
      kind: "retention-sweep",
      parameters: retention(100),
      warmup: { kind: "samples", value: 1 },
      requiredSamples: 3,
    },
    {
      id: "quick.retention.1000",
      kind: "retention-sweep",
      parameters: retention(1_000),
      warmup: { kind: "samples", value: 1 },
      requiredSamples: 3,
    },
  ],
};

export const FULL_PROFILE: PerformanceProfile = {
  name: "full",
  version: 1,
  identity: "full-v1",
  overridden: false,
  commandTimeoutMs: 7_200_000,
  workloads: [
    ...([1, 2, 4] as const).map((concurrency) => ({
      id: `full.deploy.html-1m.c${concurrency}` as ProfileWorkloadId,
      kind: "deploy" as const,
      parameters: { artifact: html(MIB), concurrency },
      warmup: { kind: "samples" as const, value: 2 },
      requiredSamples: 20,
    })),
    {
      id: "full.deploy.html-25m.c1",
      kind: "deploy",
      parameters: { artifact: html(26_214_400), concurrency: 1 },
      warmup: { kind: "samples", value: 2 },
      requiredSamples: 20,
    },
    {
      id: "full.deploy.zip-25m-expanded-100m.c1",
      kind: "deploy",
      parameters: { artifact: zip, concurrency: 1 },
      warmup: { kind: "samples", value: 2 },
      requiredSamples: 20,
    },
    {
      id: "full.deploy.dir-10.c1",
      kind: "deploy",
      parameters: { artifact: directory(10), concurrency: 1 },
      warmup: { kind: "samples", value: 2 },
      requiredSamples: 20,
    },
    ...([1, 2, 4] as const).map((concurrency) => ({
      id: `full.deploy.dir-100.c${concurrency}` as ProfileWorkloadId,
      kind: "deploy" as const,
      parameters: { artifact: directory(100), concurrency },
      warmup: { kind: "samples" as const, value: 2 },
      requiredSamples: 20,
    })),
    {
      id: "full.deploy.dir-1000.c1",
      kind: "deploy",
      parameters: { artifact: directory(1_000), concurrency: 1 },
      warmup: { kind: "samples", value: 2 },
      requiredSamples: 20,
    },
    ...([1, 10, 50] as const).map((concurrency) => ({
      id: `full.read.c${concurrency}` as ProfileWorkloadId,
      kind: "artifact-read" as const,
      parameters: read(concurrency, 30),
      warmup: { kind: "duration" as const, milliseconds: 5_000 as const },
      requiredSamples: 1_000,
    })),
    ...([100, 1_000, 10_000] as const).map((siteCount) => ({
      id: `full.retention.${siteCount}` as ProfileWorkloadId,
      kind: "retention-sweep" as const,
      parameters: retention(siteCount),
      warmup: { kind: "samples" as const, value: 1 },
      requiredSamples: 5,
    })),
    {
      id: "full.soak.c50",
      kind: "read-soak",
      parameters: {
        artifactBytes: MIB,
        concurrency: 50,
        getPerBatch: 9,
        headPerBatch: 1,
        measuredSeconds: 300,
      },
      warmup: { kind: "duration", milliseconds: 5_000 },
      requiredSamples: 1_000,
    },
  ],
};

export function profileForName(name: ProfileName): PerformanceProfile {
  return name === "quick" ? QUICK_PROFILE : FULL_PROFILE;
}
