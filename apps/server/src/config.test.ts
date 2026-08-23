import path from "node:path";

import {
  MAX_SITE_RETENTION_DAYS,
  MIN_SITE_RETENTION_DAYS,
} from "@static-html-publishing/contracts";
import { describe, expect, it } from "vitest";
import { ZodError } from "zod";

import { loadConfig } from "./config.js";
import { DEFAULT_UPLOAD_POLICY } from "./storage/upload-policy.js";

describe("loadConfig", () => {
  it("provides safe local defaults and resolves the data directory", () => {
    const workspaceDirectory = path.resolve("fixture-workspace");

    const config = loadConfig({}, workspaceDirectory);

    expect(config).toMatchObject({
      managementHost: "localhost",
      managementPort: 3_000,
      managementPublicUrl: "http://localhost:3000",
      artifactHost: "127.0.0.1",
      artifactPort: 3_001,
      artifactPublicBaseUrl: "http://127.0.0.1:3001",
      dataDirectory: path.join(workspaceDirectory, "data"),
      maxUploadBytes: DEFAULT_UPLOAD_POLICY.maxUploadBytes,
      maxExtractedBytes: DEFAULT_UPLOAD_POLICY.maxExtractedBytes,
      maxFileBytes: DEFAULT_UPLOAD_POLICY.maxFileBytes,
      maxArchiveEntries: DEFAULT_UPLOAD_POLICY.maxArchiveEntries,
      maxPathBytes: DEFAULT_UPLOAD_POLICY.maxPathBytes,
      maxPathDepth: DEFAULT_UPLOAD_POLICY.maxPathDepth,
      defaultSiteRetentionPolicy: { mode: "forever" },
      retentionSweepIntervalSeconds: 60,
      auditRetentionDays: 90,
      metricsEnabled: false,
      metricsHost: "127.0.0.1",
      metricsPort: 9_464,
    });
  });

  it.each([
    ["DEFAULT_SITE_RETENTION_DAYS", "", "custom"],
    ["DEFAULT_SITE_RETENTION_DAYS", "not-a-number", "invalid_type"],
    ["DEFAULT_SITE_RETENTION_DAYS", "-2", "custom"],
    ["DEFAULT_SITE_RETENTION_DAYS", "0", "custom"],
    ["DEFAULT_SITE_RETENTION_DAYS", "1.5", "invalid_type"],
    [
      "DEFAULT_SITE_RETENTION_DAYS",
      String(MAX_SITE_RETENTION_DAYS + 1),
      "custom",
    ],
    ["RETENTION_SWEEP_INTERVAL_SECONDS", "", "too_small"],
    ["RETENTION_SWEEP_INTERVAL_SECONDS", "not-a-number", "invalid_type"],
    ["RETENTION_SWEEP_INTERVAL_SECONDS", "0", "too_small"],
    ["RETENTION_SWEEP_INTERVAL_SECONDS", "1.5", "invalid_type"],
    ["RETENTION_SWEEP_INTERVAL_SECONDS", "86401", "too_big"],
    ["AUDIT_RETENTION_DAYS", "0", "too_small"],
    ["AUDIT_RETENTION_DAYS", "1.5", "invalid_type"],
    ["AUDIT_RETENTION_DAYS", "3651", "too_big"],
  ])(
    "rejects an invalid retention setting %s=%j before runtime composition",
    (variable, value, expectedCode) => {
      try {
        loadConfig({ [variable]: value });
        expect.fail("Expected configuration validation to fail");
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(ZodError);
        expect((error as ZodError).issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ code: expectedCode, path: [variable] }),
          ]),
        );
      }
    },
  );

  it.each(["TRUE", "1", "yes", "", " false "])(
    "rejects non-canonical METRICS_ENABLED=%j",
    (value) => {
      expect(() => loadConfig({ METRICS_ENABLED: value })).toThrow(ZodError);
    },
  );

  it("enables metrics only for the exact true value and validates listener port ownership", () => {
    expect(loadConfig({ METRICS_ENABLED: "true" })).toMatchObject({
      metricsEnabled: true,
      metricsPort: 9_464,
    });
    expect(() =>
      loadConfig({
        METRICS_ENABLED: "true",
        MANAGEMENT_PORT: "9464",
      }),
    ).toThrow(ZodError);
    expect(
      loadConfig({ METRICS_ENABLED: "false", MANAGEMENT_PORT: "9464" })
        .metricsEnabled,
    ).toBe(false);
  });

  it.each([
    "127.0.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "localhost",
    "metrics.internal",
  ])("accepts METRICS_HOST=%j as a listener address", (host) => {
    expect(loadConfig({ METRICS_HOST: host }).metricsHost).toBe(host);
  });

  it.each([
    "",
    " ",
    " metrics.internal",
    "metrics.internal ",
    "https://metrics.internal",
    "metrics.internal:9464",
    "metrics.internal/path",
    "-metrics.internal",
    "metrics-.internal",
    "metrics_internal",
    `${"a".repeat(64)}.internal`,
    `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(62)}`,
  ])("rejects invalid METRICS_HOST=%j", (host) => {
    try {
      loadConfig({ METRICS_HOST: host });
      expect.fail("Expected configuration validation to fail");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ZodError);
      expect((error as ZodError).issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "custom", path: ["METRICS_HOST"] }),
        ]),
      );
    }
  });

  it.each([
    ["-1", "1", { mode: "forever" }, 1],
    [
      String(MIN_SITE_RETENTION_DAYS),
      "1",
      { mode: "finite", days: MIN_SITE_RETENTION_DAYS },
      1,
    ],
    [
      String(MAX_SITE_RETENTION_DAYS),
      "86400",
      { mode: "finite", days: MAX_SITE_RETENTION_DAYS },
      86_400,
    ],
  ])(
    "accepts retention boundaries days=%s and interval=%s",
    (days, interval, expectedPolicy, expectedInterval) => {
      const config = loadConfig({
        DEFAULT_SITE_RETENTION_DAYS: days,
        RETENTION_SWEEP_INTERVAL_SECONDS: interval,
      });

      expect(config.defaultSiteRetentionPolicy).toEqual(expectedPolicy);
      expect(config.retentionSweepIntervalSeconds).toBe(expectedInterval);
    },
  );

  it.each([
    [
      { MANAGEMENT_PORT: "3001", ARTIFACT_PORT: "3001" },
      "ARTIFACT_PORT",
      "custom",
    ],
    [
      {
        MANAGEMENT_PUBLIC_URL: "http://localhost:3000",
        ARTIFACT_PUBLIC_BASE_URL: "http://localhost:3001",
      },
      "ARTIFACT_PUBLIC_BASE_URL",
      "custom",
    ],
    [{ MAX_UPLOAD_BYTES: "0" }, "MAX_UPLOAD_BYTES", "too_small"],
    [{ MANAGEMENT_PORT: "70000" }, "MANAGEMENT_PORT", "too_big"],
  ])(
    "rejects unsafe configuration: %s",
    (environment, expectedPath, expectedCode) => {
      try {
        loadConfig(environment);
        expect.fail("Expected configuration validation to fail");
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(ZodError);
        const validationError = error as ZodError;
        expect(validationError.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: expectedCode,
              path: [expectedPath],
            }),
          ]),
        );
      }
    },
  );

  it("parses numeric limits and an absolute custom data directory", () => {
    const dataDirectory = path.resolve("custom-data");

    const config = loadConfig({
      APP_DATA_DIR: dataDirectory,
      MAX_ARCHIVE_ENTRIES: "42",
      MAX_PATH_DEPTH: "7",
    });

    expect(config.dataDirectory).toBe(dataDirectory);
    expect(config.maxArchiveEntries).toBe(42);
    expect(config.maxPathDepth).toBe(7);
  });

  it.each([
    ["MANAGEMENT_PUBLIC_URL", "javascript:alert(1)"],
    ["MANAGEMENT_PUBLIC_URL", "mailto:admin@example.com"],
    ["MANAGEMENT_PUBLIC_URL", "https://management.example.com?mode=public"],
    ["ARTIFACT_PUBLIC_BASE_URL", "https://artifact.example.com#published"],
    ["ARTIFACT_PUBLIC_BASE_URL", "https://user:secret@artifact.example.com"],
    ["ARTIFACT_PUBLIC_BASE_URL", "https://artifact.example.com/published"],
    ["WEB_DEV_SERVER_URL", "javascript:alert(1)"],
    ["WEB_DEV_SERVER_URL", "mailto:developer@example.com"],
    ["WEB_DEV_SERVER_URL", "http://127.0.0.1:5173/vite"],
  ] satisfies Array<[keyof NodeJS.ProcessEnv, string]>)(
    "rejects a non-origin-root URL for %s: %s",
    (variable, value) => {
      expect(() => loadConfig({ [variable]: value })).toThrow(ZodError);
    },
  );

  it.each(
    [
      ["MANAGEMENT_PUBLIC_URL", "management.example.com"],
      ["ARTIFACT_PUBLIC_BASE_URL", "artifact.example.com"],
      ["WEB_DEV_SERVER_URL", "development.example.com"],
    ].flatMap(([variable, host]) => [
      [variable, `https://${host}?`],
      [variable, `https://${host}#`],
      [variable, `https://${host}/.`],
      [variable, `https://${host}/%2e`],
      [variable, `https://${host}/a/..`],
      [variable, `https://@${host}`],
    ]),
  )(
    "rejects a raw URL that normalizes to an origin root for %s: %s",
    (variable, value) => {
      expect(() => loadConfig({ [variable]: value })).toThrow(ZodError);
    },
  );

  it.each(
    (
      [
        ["MANAGEMENT_PUBLIC_URL", "management.example.com:3000"],
        ["ARTIFACT_PUBLIC_BASE_URL", "artifact.example.com:3001"],
        ["WEB_DEV_SERVER_URL", "development.example.com:5173"],
      ] as const
    ).flatMap(([variable, authority]) =>
      [
        ` https://${authority}`,
        `https://${authority} `,
        `https://${authority}\t`,
        `https://${authority}\n`,
        `https://${authority}\r`,
        `https://${authority.replace(".", " .")}`,
        `https://${authority.replace(".", "\t.")}`,
        `https://${authority.replace(".", "\n.")}`,
        `https://${authority.replace(".", "\r.")}`,
      ].map((value) => [variable, value] as const),
    ),
  )("rejects whitespace anywhere in %s: %j", (variable, value) => {
    expect(() => loadConfig({ [variable]: value })).toThrow(ZodError);
  });

  it.each([
    [
      "http://management.example.com/",
      "https://artifact.example.com/",
      "http://localhost:5173/",
    ],
    [
      "https://management.example.com",
      "http://artifact.example.com",
      "https://localhost:5173",
    ],
  ])(
    "accepts http and https origin roots and normalizes their trailing slash",
    (managementUrl, artifactUrl, developmentUrl) => {
      const config = loadConfig({
        MANAGEMENT_PUBLIC_URL: managementUrl,
        ARTIFACT_PUBLIC_BASE_URL: artifactUrl,
        WEB_DEV_SERVER_URL: developmentUrl,
      });

      expect(config.managementPublicUrl).toBe(
        managementUrl.replace(/\/$/u, ""),
      );
      expect(config.artifactPublicBaseUrl).toBe(
        artifactUrl.replace(/\/$/u, ""),
      );
      expect(config.webDevelopmentServerUrl).toBe(
        developmentUrl.replace(/\/$/u, ""),
      );
    },
  );

  it("accepts IPv6 origin roots with explicit ports", () => {
    const config = loadConfig({
      MANAGEMENT_PUBLIC_URL: "https://[2001:db8::1]:3100/",
      ARTIFACT_PUBLIC_BASE_URL: "http://[2001:db8::2]:3200",
      WEB_DEV_SERVER_URL: "https://[::1]:5173/",
    });

    expect(config.managementPublicUrl).toBe("https://[2001:db8::1]:3100");
    expect(config.artifactPublicBaseUrl).toBe("http://[2001:db8::2]:3200");
    expect(config.webDevelopmentServerUrl).toBe("https://[::1]:5173");
  });

  it.each([
    [
      "exact hostname with different ports",
      "https://publisher.example.test:3100",
      "https://publisher.example.test:3200",
    ],
    [
      "hostname case with different schemes and ports",
      "https://PUBLISHER.example.test:3100",
      "http://publisher.EXAMPLE.test:3200",
    ],
    [
      "trailing DNS root dot",
      "https://publisher.example.test.:3100",
      "https://publisher.example.test:3200",
    ],
    [
      "case and repeated trailing DNS root dots with different ports",
      "https://PUBLISHER.example.test..:3100",
      "http://publisher.EXAMPLE.test.:3200",
    ],
  ])(
    "rejects public URLs sharing a DNS host by %s",
    (_description, managementPublicUrl, artifactPublicBaseUrl) => {
      try {
        loadConfig({
          MANAGEMENT_PUBLIC_URL: managementPublicUrl,
          ARTIFACT_PUBLIC_BASE_URL: artifactPublicBaseUrl,
        });
        expect.fail("Expected configuration validation to fail");
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(ZodError);
        expect((error as ZodError).issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: "custom",
              message: "Management and artifact public hosts must be different",
              path: ["ARTIFACT_PUBLIC_BASE_URL"],
            }),
          ]),
        );
      }
    },
  );

  it("compares Unicode and punycode DNS names as the same public host", () => {
    expect(() =>
      loadConfig({
        MANAGEMENT_PUBLIC_URL: "https://b\u00fccher.example.:3100",
        ARTIFACT_PUBLIC_BASE_URL: "http://xn--bcher-kva.example:3200",
      }),
    ).toThrow(ZodError);
  });

  it("compares canonical IPv6 literals without applying DNS root-dot handling", () => {
    expect(() =>
      loadConfig({
        MANAGEMENT_PUBLIC_URL: "https://[2001:0DB8:0:0:0:0:0:1]:3100",
        ARTIFACT_PUBLIC_BASE_URL: "http://[2001:db8::1]:3200",
      }),
    ).toThrow(ZodError);

    const config = loadConfig({
      MANAGEMENT_PUBLIC_URL: "https://[2001:db8::1]:3100",
      ARTIFACT_PUBLIC_BASE_URL: "http://[2001:db8::2]:3200",
    });
    expect(config.managementPublicUrl).toBe("https://[2001:db8::1]:3100");
    expect(config.artifactPublicBaseUrl).toBe("http://[2001:db8::2]:3200");
  });

  it("preserves configured public URL spelling for distinct DNS hosts", () => {
    const config = loadConfig({
      MANAGEMENT_PUBLIC_URL: "https://PUBLISHER.example.test.:3100/",
      ARTIFACT_PUBLIC_BASE_URL: "http://pages.example.test.:3200/",
    });

    expect(config.managementPublicUrl).toBe(
      "https://PUBLISHER.example.test.:3100",
    );
    expect(config.artifactPublicBaseUrl).toBe(
      "http://pages.example.test.:3200",
    );
  });
});
