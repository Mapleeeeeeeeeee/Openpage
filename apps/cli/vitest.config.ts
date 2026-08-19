import { defineConfig } from "vitest/config";

const globalCoverageThreshold = {
  branches: 80,
  functions: 80,
  lines: 80,
  statements: 80,
};

const foundationCoverageThreshold = {
  branches: 90,
  functions: 90,
  lines: 90,
  statements: 90,
};

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/main.ts"],
      thresholds: {
        ...globalCoverageThreshold,
        "src/api/**/*.ts": foundationCoverageThreshold,
        "src/artifacts/artifact-errors.ts": foundationCoverageThreshold,
        "src/artifacts/artifact-file.ts": foundationCoverageThreshold,
        "src/artifacts/artifact-preparer.ts": foundationCoverageThreshold,
        "src/artifacts/directory-zip.ts": foundationCoverageThreshold,
        "src/artifacts/index.ts": foundationCoverageThreshold,
        "src/artifacts/verified-file-handle.ts": foundationCoverageThreshold,
        "src/artifacts/zip-preflight.ts": foundationCoverageThreshold,
        "src/commands/**/*.ts": foundationCoverageThreshold,
        "src/config/**/*.ts": foundationCoverageThreshold,
        "src/output/**/*.ts": foundationCoverageThreshold,
        "src/targets/**/*.ts": foundationCoverageThreshold,
      },
    },
  },
});
