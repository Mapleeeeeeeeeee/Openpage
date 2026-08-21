import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const workspaceDirectory = fileURLToPath(
  new URL("../../../../", import.meta.url),
);
const entryPoint = fileURLToPath(new URL("../../src/main.ts", import.meta.url));
const tsxImport = import.meta.resolve("tsx");

describe("production server entry configuration", () => {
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
    "reports the structured host-conflict diagnostic for %s",
    async (_description, managementPublicUrl, artifactPublicBaseUrl) => {
      const result = await runEntryPoint({
        MANAGEMENT_PUBLIC_URL: managementPublicUrl,
        ARTIFACT_PUBLIC_BASE_URL: artifactPublicBaseUrl,
      });

      expect(result).toMatchObject({ code: 1, signal: null, stdout: "" });
      const records = result.stderr
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        level: "fatal",
        component: "application",
        event: "application.start.failed",
        diagnostic: "CONFIG_PUBLIC_HOST_CONFLICT",
        outcome: "failed",
      });
    },
  );
});

async function runEntryPoint(overrides: Record<string, string>): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const child = spawn(process.execPath, ["--import", tsxImport, entryPoint], {
    cwd: workspaceDirectory,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      MANAGEMENT_HOST: "127.0.0.1",
      MANAGEMENT_PORT: "3000",
      ARTIFACT_HOST: "127.0.0.1",
      ARTIFACT_PORT: "3001",
      ...overrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const [code, signal] = (await once(child, "exit")) as [
    number | null,
    NodeJS.Signals | null,
  ];
  return {
    code,
    signal,
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  };
}
