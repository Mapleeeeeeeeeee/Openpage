import { defineConfig } from "vitest/config";

const baselineCoverageThreshold = {
  branches: 80,
  functions: 80,
  lines: 80,
  statements: 80,
};

const coreCoverageThreshold = {
  branches: 90,
  functions: 90,
  lines: 90,
  statements: 90,
};

export default defineConfig({
  test: {
    passWithNoTests: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      thresholds: {
        ...baselineCoverageThreshold,
        "src/repositories/**/*.ts": coreCoverageThreshold,
        "src/services/**/*.ts": coreCoverageThreshold,
        "src/storage/**/*.ts": coreCoverageThreshold,
      },
    },
  },
});
