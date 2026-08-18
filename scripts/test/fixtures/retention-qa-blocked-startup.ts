import { createServer, type Server } from "node:http";
import { once } from "node:events";
import path from "node:path";

import {
  createDefaultRetentionQaHarnessDependencies,
  RetentionQaStartupCancelledError,
  runRetentionQaHarness,
  type RetentionQaHarnessApplication,
} from "../../retention-qa-harness.ts";

const LOOPBACK_HOST = "127.0.0.1";
const startupFailureMode = process.argv[2] ?? "cancel";
if (startupFailureMode !== "cancel" && startupFailureMode !== "generic") {
  throw new Error("Expected blocked startup fixture mode to be cancel or generic");
}

await runRetentionQaHarness({
  ...createDefaultRetentionQaHarnessDependencies(),
  async createApplication({ config }) {
    return createBlockedApplication(config.dataDirectory);
  },
});

function createBlockedApplication(dataDirectory: string): RetentionQaHarnessApplication {
  const managementServer = createServer();
  const artifactServer = createServer();
  let releaseStartup!: () => void;
  const startupBlock = new Promise<void>((resolve) => {
    releaseStartup = resolve;
  });
  let closePromise: Promise<void> | null = null;

  return {
    async start() {
      await Promise.all([
        listenOnLoopback(managementServer),
        listenOnLoopback(artifactServer),
      ]);
      console.log(JSON.stringify({
        event: "blocked",
        runDirectory: path.dirname(dataDirectory),
        managementOrigin: serverOrigin(managementServer),
        artifactOrigin: serverOrigin(artifactServer),
      }));
      await startupBlock;
      if (startupFailureMode === "cancel") {
        throw new RetentionQaStartupCancelledError();
      }
      throw new Error("Application was closed during startup");
    },
    async close() {
      if (closePromise !== null) {
        return await closePromise;
      }
      const pendingClose = (async () => {
        console.log(JSON.stringify({ event: "shutdown-started" }));
        process.stdin.resume();
        await once(process.stdin, "data");
        releaseStartup();
        await Promise.all([
          closeServer(managementServer),
          closeServer(artifactServer),
        ]);
      })();
      closePromise = pendingClose;
      return await pendingClose;
    },
    async sweep() {},
    managementAddress: () => managementServer.address(),
    artifactAddress: () => artifactServer.address(),
    hasOpenListeners: () => managementServer.listening || artifactServer.listening,
    forceCloseConnections() {
      managementServer.closeAllConnections();
      artifactServer.closeAllConnections();
    },
  };
}

async function listenOnLoopback(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

function serverOrigin(server: Server): string {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected fixture listener to use a TCP address");
  }
  return `http://${LOOPBACK_HOST}:${address.port}`;
}
