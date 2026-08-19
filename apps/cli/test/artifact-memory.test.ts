import { fork } from "node:child_process";
import {
  createServer,
  request as createHttpRequest,
  type IncomingMessage,
} from "node:http";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  createApplication,
  type Application,
  type ApplicationPaths,
} from "../../server/src/app.js";
import { loadConfig } from "../../server/src/config.js";

const cliRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const fixture = path.join(
  cliRoot,
  "test",
  "fixtures",
  "artifact-memory-check.mjs",
);
const PAUSE_AFTER_BYTES = 1 * 1_024 * 1_024;
const MAX_RSS_DELTA_BYTES = 64 * 1_024 * 1_024;
const PAYLOAD_BYTES = 128 * 1_024 * 1_024;
const migrationsDirectory = fileURLToPath(
  new URL("../../../migrations", import.meta.url),
);

describe("large artifact streaming", () => {
  it.each(["html", "zip"] as const)(
    "keeps a paused 128 MiB %s command file-backed until the server resumes",
    async (kind) => {
      const realServer = await startRealServer();
      let pausedRequest: IncomingMessage | null = null;
      let resolvePaused!: () => void;
      const paused = new Promise<void>((resolve) => {
        resolvePaused = resolve;
      });
      const server = createServer((request, response) => {
        if (request.url === undefined) {
          response.writeHead(400).end();
          return;
        }
        const upstream = createHttpRequest(
          new URL(request.url, realServer.managementOrigin),
          { method: request.method, headers: request.headers },
          (upstreamResponse) => {
            response.writeHead(upstreamResponse.statusCode ?? 500, {
              ...upstreamResponse.headers,
              connection: "close",
            });
            upstreamResponse.pipe(response);
          },
        );
        upstream.once("error", (error) => response.destroy(error));
        let receivedBytes = 0;
        let hasUpstreamBackpressure = false;
        let isIntentionallyPaused = false;
        const resumeWhenReady = (): void => {
          if (!isIntentionallyPaused && !hasUpstreamBackpressure) {
            request.resume();
          }
        };
        request.on("data", (chunk: Buffer) => {
          receivedBytes += chunk.length;
          const canContinue = upstream.write(chunk);
          if (!canContinue) {
            hasUpstreamBackpressure = true;
            request.pause();
            upstream.once("drain", () => {
              hasUpstreamBackpressure = false;
              resumeWhenReady();
            });
          }
          if (pausedRequest === null && receivedBytes >= PAUSE_AFTER_BYTES) {
            pausedRequest = request;
            isIntentionallyPaused = true;
            request.pause();
            resolvePaused();
          }
        });
        request.once("end", () => {
          upstream.end();
        });
        request.once("aborted", () => upstream.destroy());
        realServer.resumeUpload = () => {
          isIntentionallyPaused = false;
          resumeWhenReady();
        };
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Expected an internet listener address");
      }
      const child = fork(fixture, [kind, `http://127.0.0.1:${address.port}`], {
        cwd: cliRoot,
        execArgv: ["--expose-gc"],
        silent: true,
      });
      const childExit = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
      });
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      try {
        await withTimeout(
          paused,
          15_000,
          "upload did not reach the pause boundary",
        );
        child.send({ type: "measure" });
        const measurement = await waitForChildMessage<{
          type: "measurement";
          completed: boolean;
          payloadBytes: number;
          platform: NodeJS.Platform;
          baselinePeakRssBytes: number;
          peakRssBytes: number;
          peakRssDeltaBytes: number;
        }>(child, "measurement");
        expect(measurement).toMatchObject({
          completed: false,
          payloadBytes: PAYLOAD_BYTES,
          platform: process.platform,
        });
        expect(measurement.peakRssBytes).toBeGreaterThanOrEqual(
          measurement.baselinePeakRssBytes,
        );
        expect(measurement.peakRssDeltaBytes).toBeLessThan(MAX_RSS_DELTA_BYTES);
        expect(realServer.application.repository.list()).toEqual([]);

        realServer.resumeUpload();
        const completed = await waitForChildMessage<{
          type: "completed";
          exitCode: number;
          rootRemoved: boolean;
          temporaryEntries: string[];
          stdout: string;
        }>(child, "completed");
        expect(completed.exitCode).toBe(0);
        expect(completed.rootRemoved).toBe(true);
        expect(completed.temporaryEntries).toEqual([]);
        const deployed = JSON.parse(completed.stdout) as {
          data: { site: { id: string } };
        };
        expect(deployed).toMatchObject({
          ok: true,
          data: {
            site: {
              deployments: [
                {
                  sourceKind: kind,
                  sourceFilename: kind === "html" ? "large.html" : "large.zip",
                },
              ],
            },
          },
        });
        expect(
          realServer.application.repository.findDetailById(
            deployed.data.site.id,
          ),
        ).not.toBeNull();
        const deleteResponse = await fetch(
          `${realServer.managementOrigin}/api/sites/${deployed.data.site.id}`,
          { method: "DELETE" },
        );
        expect(deleteResponse.status).toBe(204);
        expect(realServer.application.repository.list()).toEqual([]);
        expect(
          await readdir(path.join(realServer.dataDirectory, "tmp")),
        ).toEqual([]);
        expect(
          await readdir(path.join(realServer.dataDirectory, "artifacts")),
        ).toEqual([]);
        const exitCode = await withTimeout(
          childExit,
          5_000,
          "streaming child did not exit",
        );
        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
      } finally {
        child.kill("SIGKILL");
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await realServer.close();
      }
    },
    60_000,
  );
});

type RealServerHarness = {
  application: Application;
  dataDirectory: string;
  managementOrigin: string;
  resumeUpload(): void;
  close(): Promise<void>;
};

async function startRealServer(): Promise<RealServerHarness> {
  const rootDirectory = await mkdtemp(
    path.join(tmpdir(), "page-memory-server-"),
  );
  const dataDirectory = path.join(rootDirectory, "data");
  const webDistributionDirectory = path.join(rootDirectory, "web");
  await mkdir(webDistributionDirectory, { recursive: true });
  const config = loadConfig(
    {
      NODE_ENV: "production",
      APP_DATA_DIR: dataDirectory,
      MANAGEMENT_HOST: "127.0.0.1",
      MANAGEMENT_PORT: "3000",
      MANAGEMENT_PUBLIC_URL: "http://localhost:3000",
      ARTIFACT_HOST: "127.0.0.1",
      ARTIFACT_PORT: "3001",
      ARTIFACT_PUBLIC_BASE_URL: "http://127.0.0.1:3001",
      MAX_UPLOAD_BYTES: String(PAYLOAD_BYTES + 1 * 1_024 * 1_024),
      MAX_EXTRACTED_BYTES: String(PAYLOAD_BYTES),
      MAX_FILE_BYTES: String(PAYLOAD_BYTES),
    },
    rootDirectory,
  );
  const paths: ApplicationPaths = {
    migrationsDirectory,
    webDistributionDirectory,
  };
  const application = await createApplication(config, paths);
  const managementOrigin = await application.managementServer.listen({
    host: "127.0.0.1",
    port: 0,
  });
  let closed = false;
  return {
    application,
    dataDirectory,
    managementOrigin,
    resumeUpload() {
      throw new Error("The slow reader has not paused an upload");
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      application.managementServer.server.closeAllConnections();
      application.artifactServer.server.closeAllConnections();
      await application.close();
      await rm(rootDirectory, { recursive: true, force: true });
    },
  };
}

async function waitForChildMessage<T extends { type: string }>(
  child: ReturnType<typeof fork>,
  type: T["type"],
): Promise<T> {
  return await withTimeout(
    new Promise<T>((resolve, reject) => {
      const onMessage = (message: unknown): void => {
        if (
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === type
        ) {
          cleanup();
          resolve(message as T);
        }
      };
      const onExit = (code: number | null): void => {
        cleanup();
        reject(
          new Error(`Streaming child exited before ${type}: ${String(code)}`),
        );
      };
      const cleanup = (): void => {
        child.off("message", onMessage);
        child.off("exit", onExit);
      };
      child.on("message", onMessage);
      child.once("exit", onExit);
    }),
    15_000,
    `streaming child did not report ${type}`,
  );
}

async function withTimeout<T>(
  promise: Promise<T>,
  milliseconds: number,
  message: string,
): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
