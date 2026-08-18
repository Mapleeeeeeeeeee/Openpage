import { createServer, type Server } from "node:http";
import path from "node:path";

import {
  createDefaultRetentionQaHarnessDependencies,
  runRetentionQaHarness,
  type RetentionQaHarnessApplication,
} from "../../retention-qa-harness.ts";

const LOOPBACK_HOST = "127.0.0.1";
const mode = process.argv[2];
if (mode !== "cancel" && mode !== "fail") {
  throw new Error("Expected delayed control fixture mode to be cancel or fail");
}

const defaultDependencies = createDefaultRetentionQaHarnessDependencies();
let runDirectory: string | undefined;
let applicationFixture: ReturnType<typeof createFixtureApplication> | undefined;

runRetentionQaHarness({
  ...defaultDependencies,
  async createApplication({ config }) {
    runDirectory = path.dirname(config.dataDirectory);
    applicationFixture = createFixtureApplication();
    return applicationFixture.application;
  },
  createControlServer(options) {
    const controlServer = defaultDependencies.createControlServer(options);
    let releaseListen!: () => void;
    const listenBlock = new Promise<void>((resolve) => {
      releaseListen = resolve;
    });
    return {
      server: controlServer.server,
      async listen() {
        const controlOrigin = await controlServer.listen();
        if (runDirectory === undefined || applicationFixture === undefined) {
          throw new Error("Fixture application was not initialized");
        }
        console.log(JSON.stringify({
          event: "control-listen-delayed",
          runDirectory,
          controlOrigin,
          managementOrigin: applicationFixture.managementOrigin(),
          artifactOrigin: applicationFixture.artifactOrigin(),
        }));
        await listenBlock;
        if (mode === "fail") {
          throw new Error("simulated independent control startup failure");
        }
        return controlOrigin;
      },
      async close() {
        await controlServer.close();
        releaseListen();
      },
    };
  },
}).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "unknown startup failure";
  console.error(`Retention QA delayed-control fixture failed: ${message}`);
  process.exitCode = 1;
});

function createFixtureApplication(): {
  application: RetentionQaHarnessApplication;
  managementOrigin(): string;
  artifactOrigin(): string;
} {
  const managementServer = createServer();
  const artifactServer = createServer();
  let closePromise: Promise<void> | null = null;

  return {
    application: {
      async start() {
        await Promise.all([
          listenOnLoopback(managementServer),
          listenOnLoopback(artifactServer),
        ]);
      },
      async close() {
        if (closePromise !== null) {
          return await closePromise;
        }
        const pendingClose = Promise.all([
          closeServer(managementServer),
          closeServer(artifactServer),
        ]).then(() => undefined);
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
    },
    managementOrigin: () => serverOrigin(managementServer),
    artifactOrigin: () => serverOrigin(artifactServer),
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
