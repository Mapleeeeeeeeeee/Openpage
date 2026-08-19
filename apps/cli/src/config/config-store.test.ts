import { fork, type ChildProcess } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ConfigStore } from "./config-store.js";

const temporaryDirectories: string[] = [];
const childProcesses = new Set<ChildProcess>();

async function makeConfigStore(hooks = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "openpage-config-test-"));
  temporaryDirectories.push(root);
  return {
    root,
    store: new ConfigStore({
      configDirectory: path.join(root, "config"),
      hooks,
    }),
  };
}

afterEach(async () => {
  for (const child of childProcesses) {
    child.kill("SIGKILL");
  }
  childProcesses.clear();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("ConfigStore", () => {
  it("uses the OS user config directory by default without creating it", () => {
    const store = new ConfigStore();
    expect(store.configPath).toMatch(/openpage.*config\.json/iu);
  });

  it("atomically stores a normalized API URL with private permissions", async () => {
    const { store } = await makeConfigStore();
    await expect(store.setApiUrl("https://pages.example/")).resolves.toEqual({
      apiUrl: "https://pages.example",
    });
    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://pages.example",
    });
    expect((await stat(store.configDirectory)).mode & 0o777).toBe(0o700);
    expect((await stat(store.configPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(store.configPath, "utf8")).toBe(
      '{\n  "apiUrl": "https://pages.example"\n}\n',
    );
  });

  it("replaces the complete config and removes it on unset", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://first.example");
    await store.setApiUrl("https://second.example");
    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://second.example",
    });
    await expect(store.unsetApiUrl()).resolves.toBe(true);
    await expect(store.read()).resolves.toBeNull();
    await expect(store.unsetApiUrl()).resolves.toBe(false);
  });

  it.each([
    ["malformed JSON", "{"],
    ["unknown fields", '{"apiUrl":"https://pages.example","token":"secret"}'],
    ["invalid URL", '{"apiUrl":"file:///tmp/server"}'],
  ])("rejects %s without altering its bytes", async (_name, content) => {
    const { store } = await makeConfigStore();
    await mkdir(store.configDirectory, { recursive: true });
    await writeFile(store.configPath, content);
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      exitCode: 2,
    });
    await expect(store.unsetApiUrl()).rejects.toMatchObject({
      code: "CONFIG_INVALID",
    });
    expect(await readFile(store.configPath, "utf8")).toBe(content);
  });

  it("does not create a directory when reading or unsetting missing config", async () => {
    const { store } = await makeConfigStore();
    await expect(store.read()).resolves.toBeNull();
    await expect(store.unsetApiUrl()).resolves.toBe(false);
    await expect(stat(store.configDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("preserves old bytes when replacement fails before the atomic rename", async () => {
    const { store: initialStore } = await makeConfigStore();
    await initialStore.setApiUrl("https://old.example");
    const oldBytes = await readFile(initialStore.configPath);
    const failingStore = new ConfigStore({
      configDirectory: initialStore.configDirectory,
      hooks: {
        beforeReplace() {
          throw new Error("injected replace failure");
        },
      },
    });
    await expect(
      failingStore.setApiUrl("https://new.example"),
    ).rejects.toMatchObject({ code: "CONFIG_IO_ERROR" });
    expect(await readFile(initialStore.configPath)).toEqual(oldBytes);
  });

  it("restores old bytes when durable replacement or removal fails", async () => {
    const { store: initialStore } = await makeConfigStore();
    await initialStore.setApiUrl("https://old.example");
    const failingStore = new ConfigStore({
      configDirectory: initialStore.configDirectory,
      hooks: {
        beforeDirectorySync() {
          throw new Error("injected sync failure");
        },
      },
    });
    await expect(
      failingStore.setApiUrl("https://new.example"),
    ).rejects.toMatchObject({ code: "CONFIG_IO_ERROR" });
    await expect(initialStore.read()).resolves.toEqual({
      apiUrl: "https://old.example",
    });
    await expect(failingStore.unsetApiUrl()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
    await expect(initialStore.read()).resolves.toEqual({
      apiUrl: "https://old.example",
    });
  });

  it("removes a newly created config when its durable commit fails", async () => {
    const { root } = await makeConfigStore();
    const store = new ConfigStore({
      configDirectory: path.join(root, "new-config"),
      hooks: {
        beforeDirectorySync() {
          throw new Error("injected sync failure");
        },
      },
    });
    await expect(store.setApiUrl("https://new.example")).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
    await expect(store.read()).resolves.toBeNull();
  });

  it("recovers the old endpoint after a writer crashes during replacement", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://old.example");
    const writer = spawnWorker(
      store.configDirectory,
      "set-paused",
      "https://new.example",
    );
    await nextMessage(writer, "paused");
    writer.kill("SIGKILL");
    await waitForExit(writer);

    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://old.example",
    });
    expect(await transactionArtifacts(store.configDirectory)).toEqual([]);
  });

  it("blocks a concurrent reader until replacement commits without exposing null or a wrong endpoint", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://old.example");
    const writer = spawnWorker(
      store.configDirectory,
      "set-paused",
      "https://new.example",
    );
    await nextMessage(writer, "paused");
    await nextMessage(writer, "heartbeat");
    expect(await transactionArtifacts(store.configDirectory)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/\.backup$/u),
        expect.stringMatching(/\.transaction\.json$/u),
      ]),
    );

    const reader = spawnWorker(store.configDirectory, "read");
    await expect(noMessageWithin(reader, 100)).resolves.toBe(true);
    const writerResult = nextMessage(writer, "result");
    const readerResult = nextMessage(reader, "result");
    writer.send?.("continue");
    await expect(writerResult).resolves.toMatchObject({
      value: { apiUrl: "https://new.example" },
    });
    await expect(readerResult).resolves.toMatchObject({
      value: { apiUrl: "https://new.example" },
    });
    expect(await transactionArtifacts(store.configDirectory)).toEqual([]);
  });

  it("keeps the live rollback backup until a failed writer restores it for a waiting reader", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://old.example");
    const writer = spawnWorker(
      store.configDirectory,
      "set-paused-fail",
      "https://new.example",
    );
    await nextMessage(writer, "paused");
    const reader = spawnWorker(store.configDirectory, "read");
    await expect(noMessageWithin(reader, 100)).resolves.toBe(true);
    expect(await transactionArtifacts(store.configDirectory)).toEqual(
      expect.arrayContaining([expect.stringMatching(/\.backup$/u)]),
    );

    const writerError = nextMessage(writer, "error");
    const readerResult = nextMessage(reader, "result");
    writer.send?.("continue");
    await expect(writerError).resolves.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
    await expect(readerResult).resolves.toMatchObject({
      value: { apiUrl: "https://old.example" },
    });
  });

  it("aborts safely and restores the old config when the lock heartbeat fails", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://old.example");
    const writer = spawnWorker(
      store.configDirectory,
      "set-heartbeat-fail-paused",
      "https://new.example",
    );
    await nextMessage(writer, "paused");
    await nextMessage(writer, "heartbeat-failed");
    const writerError = nextMessage(writer, "error");
    writer.send?.("continue");
    await expect(writerError).resolves.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://old.example",
    });
  });

  it("observes an asynchronous heartbeat failure before committing in the same process", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://old.example");
    const pause = deferred<void>();
    const resume = deferred<void>();
    const heartbeatFailed = deferred<void>();
    let isPaused = false;
    const writer = new ConfigStore({
      configDirectory: store.configDirectory,
      lockHeartbeatIntervalMilliseconds: 10,
      hooks: {
        async beforeDirectorySync() {
          isPaused = true;
          pause.resolve();
          await resume.promise;
          isPaused = false;
        },
        beforeHeartbeat() {
          if (isPaused) {
            heartbeatFailed.resolve();
            throw new Error("injected heartbeat failure");
          }
        },
      },
    });
    const write = writer.setApiUrl("https://new.example");
    await pause.promise;
    await heartbeatFailed.promise;
    resume.resolve();
    await expect(write).rejects.toMatchObject({ code: "CONFIG_IO_ERROR" });
    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://old.example",
    });
  });

  it("serializes concurrent operations in one process as well as across processes", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://old.example");
    const pause = deferred<void>();
    const resume = deferred<void>();
    const heartbeat = deferred<void>();
    let isPaused = false;
    const writerStore = new ConfigStore({
      configDirectory: store.configDirectory,
      hooks: {
        async beforeDirectorySync() {
          isPaused = true;
          pause.resolve();
          await resume.promise;
          isPaused = false;
        },
        afterHeartbeat() {
          if (isPaused) {
            heartbeat.resolve();
          }
        },
      },
    });
    const write = writerStore.setApiUrl("https://new.example");
    await pause.promise;
    await heartbeat.promise;
    let readSettled = false;
    const read = store.read().finally(() => {
      readSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readSettled).toBe(false);
    resume.resolve();
    await expect(write).resolves.toEqual({ apiUrl: "https://new.example" });
    await expect(read).resolves.toEqual({ apiUrl: "https://new.example" });
  });

  it("recovers prepared and committed transaction journals deterministically", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://old.example");

    const preparedId = "11111111-1111-4111-8111-111111111111";
    await writeTransaction(store.configDirectory, preparedId, {
      operation: "set",
      phase: "prepared",
      hadExisting: true,
    });
    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://old.example",
    });

    const committedId = "22222222-2222-4222-8222-222222222222";
    await writeFile(
      path.join(store.configDirectory, `.config.json.${committedId}.backup`),
      '{"apiUrl":"https://old.example"}\n',
    );
    await writeFile(
      store.configPath,
      '{"apiUrl":"https://committed.example"}\n',
    );
    await writeTransaction(store.configDirectory, committedId, {
      operation: "set",
      phase: "committed",
      hadExisting: true,
    });
    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://committed.example",
    });
    expect(await transactionArtifacts(store.configDirectory)).toEqual([]);
  });

  it("rolls back an interrupted first write to an absent config", async () => {
    const { store } = await makeConfigStore();
    await mkdir(store.configDirectory, { recursive: true });
    await writeFile(store.configPath, '{"apiUrl":"https://partial.example"}\n');
    await writeTransaction(
      store.configDirectory,
      "33333333-3333-4333-8333-333333333333",
      { operation: "set", phase: "prepared", hadExisting: false },
    );
    await expect(store.read()).resolves.toBeNull();
  });

  it("removes stale incomplete locks and legacy or orphan transaction files", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://pages.example");
    const lockPath = path.join(store.configDirectory, ".config.json.lock");
    await mkdir(lockPath);
    const old = new Date(Date.now() - 5_000);
    await utimes(lockPath, old, old);
    await writeFile(
      path.join(store.configDirectory, ".config.json.legacy.tombstone"),
      "legacy",
    );
    await writeFile(
      path.join(
        store.configDirectory,
        ".config.json.44444444-4444-4444-8444-444444444444.tmp",
      ),
      "orphan",
    );

    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://pages.example",
    });
    expect(await readdir(store.configDirectory)).toEqual(["config.json"]);
  });

  it.each([
    ["malformed JSON", "{"],
    ["invalid owner fields", '{"pid":"not-a-number","token":"bad"}'],
  ])(
    "waits for and then recovers a fresh lock with %s",
    async (_name, owner) => {
      const { store } = await makeConfigStore();
      await store.setApiUrl("https://pages.example");
      const lockPath = path.join(store.configDirectory, ".config.json.lock");
      await mkdir(lockPath);
      await writeFile(path.join(lockPath, "owner.json"), owner);
      await expect(store.read()).resolves.toEqual({
        apiUrl: "https://pages.example",
      });
    },
  );

  it("reports a canonical config path that cannot be read as a file", async () => {
    const { store } = await makeConfigStore();
    await mkdir(store.configDirectory, { recursive: true });
    await mkdir(store.configPath);
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
  });

  it("does not commit or remove a lock whose ownership token changed", async () => {
    const { store } = await makeConfigStore();
    const replacementToken = "66666666-6666-4666-8666-666666666666";
    const lockPath = path.join(store.configDirectory, ".config.json.lock");
    const writer = new ConfigStore({
      configDirectory: store.configDirectory,
      hooks: {
        async beforeDirectorySync() {
          await writeFile(
            path.join(lockPath, "owner.json"),
            `${JSON.stringify({ pid: process.pid, token: replacementToken })}\n`,
          );
        },
      },
    });
    await expect(
      writer.setApiUrl("https://pages.example"),
    ).rejects.toMatchObject({ code: "CONFIG_IO_ERROR" });
    await expect(stat(lockPath)).resolves.toBeDefined();
    await rm(lockPath, { recursive: true, force: true });
    await expect(store.read()).resolves.toBeNull();
  });

  it("fails within the configured bound while another live process owns the lock", async () => {
    const { store } = await makeConfigStore();
    await mkdir(store.configDirectory, { recursive: true });
    const lockPath = path.join(store.configDirectory, ".config.json.lock");
    await mkdir(lockPath);
    await writeFile(
      path.join(lockPath, "owner.json"),
      `${JSON.stringify({
        pid: process.pid,
        token: "77777777-7777-4777-8777-777777777777",
      })}\n`,
    );
    const boundedStore = new ConfigStore({
      configDirectory: store.configDirectory,
      lockTimeoutMilliseconds: 5,
    });
    await expect(boundedStore.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
  });

  it("reclaims an expired lease even when its recorded PID is currently alive", async () => {
    const { store } = await makeConfigStore();
    await mkdir(store.configDirectory, { recursive: true });
    const lockPath = path.join(store.configDirectory, ".config.json.lock");
    const ownerPath = path.join(lockPath, "owner.json");
    await mkdir(lockPath);
    await writeFile(
      ownerPath,
      `${JSON.stringify({
        pid: process.pid,
        token: "88888888-8888-4888-8888-888888888888",
      })}\n`,
    );
    const expired = new Date(Date.now() - 5_000);
    await utimes(ownerPath, expired, expired);
    const recoveringStore = new ConfigStore({
      configDirectory: store.configDirectory,
      lockStaleMilliseconds: 100,
    });
    await expect(recoveringStore.read()).resolves.toBeNull();
    await expect(stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("restores a quarantined lock when an in-flight heartbeat proves the lease is fresh", async () => {
    const { store } = await makeConfigStore();
    await mkdir(store.configDirectory, { recursive: true });
    const lockPath = path.join(store.configDirectory, ".config.json.lock");
    const ownerPath = path.join(lockPath, "owner.json");
    await mkdir(lockPath);
    await writeFile(
      ownerPath,
      `${JSON.stringify({
        pid: process.pid,
        token: "99999999-9999-4999-8999-999999999999",
      })}\n`,
    );
    const expired = new Date(Date.now() - 5_000);
    await utimes(ownerPath, expired, expired);
    const contender = new ConfigStore({
      configDirectory: store.configDirectory,
      lockStaleMilliseconds: 100,
      lockTimeoutMilliseconds: 5,
      hooks: {
        async afterLockQuarantined(quarantinePath) {
          const now = new Date();
          await utimes(path.join(quarantinePath, "owner.json"), now, now);
        },
      },
    });
    await expect(contender.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
    await expect(stat(lockPath)).resolves.toBeDefined();
  });

  it("reports a corrupt crash journal instead of guessing recovery state", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://pages.example");
    await writeFile(
      path.join(
        store.configDirectory,
        ".config.json.55555555-5555-4555-8555-555555555555.transaction.json",
      ),
      "not-json",
    );
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
  });

  it("rejects a config directory path that is an existing file", async () => {
    const { root } = await makeConfigStore();
    const invalidDirectory = path.join(root, "not-a-directory");
    await writeFile(invalidDirectory, "file");
    const store = new ConfigStore({ configDirectory: invalidDirectory });
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
  });
});

function spawnWorker(
  configDirectory: string,
  operation: string,
  value = "",
): ChildProcess {
  const child = fork(
    path.resolve("test/fixtures/config-store-worker.mjs"),
    [configDirectory, operation, value],
    { cwd: path.resolve("."), silent: true },
  );
  childProcesses.add(child);
  child.once("exit", () => childProcesses.delete(child));
  return child;
}

async function nextMessage(
  child: ChildProcess,
  expectedType: string,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("worker message timed out")),
      5_000,
    );
    const onMessage = (message: unknown): void => {
      if (
        typeof message === "object" &&
        message !== null &&
        "type" in message &&
        message.type === expectedType
      ) {
        clearTimeout(timeout);
        child.off("message", onMessage);
        child.off("exit", onExit);
        resolve(message as Record<string, unknown>);
      }
    };
    const onExit = (code: number | null): void => {
      clearTimeout(timeout);
      child.off("message", onMessage);
      reject(
        new Error(`worker exited before ${expectedType}: ${code ?? "signal"}`),
      );
    };
    child.on("message", onMessage);
    child.once("exit", onExit);
  });
}

async function noMessageWithin(
  child: ChildProcess,
  milliseconds: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const onMessage = (): void => {
      clearTimeout(timeout);
      resolve(false);
    };
    const timeout = setTimeout(() => {
      child.off("message", onMessage);
      resolve(true);
    }, milliseconds);
    child.once("message", onMessage);
  });
}

async function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
}

async function transactionArtifacts(
  configDirectory: string,
): Promise<string[]> {
  return (await readdir(configDirectory)).filter((entry) =>
    /^\.config\.json\..+\.(?:backup|tmp|transaction\.json|transaction\.next)$/u.test(
      entry,
    ),
  );
}

async function writeTransaction(
  configDirectory: string,
  id: string,
  state: {
    operation: "set" | "unset";
    phase: "prepared" | "committed";
    hadExisting: boolean;
  },
): Promise<void> {
  await writeFile(
    path.join(configDirectory, `.config.json.${id}.transaction.json`),
    `${JSON.stringify({ version: 1, ...state })}\n`,
  );
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}
