import { defineConfig } from "vitest/config";

const artifactPolicyCoverageThreshold = {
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
      thresholds: artifactPolicyCoverageThreshold,
    },
  },
});
