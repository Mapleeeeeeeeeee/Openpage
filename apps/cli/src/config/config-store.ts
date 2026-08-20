import { randomUUID } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";

import envPaths from "env-paths";
import { z } from "zod";

import { CliError } from "../cli-error.js";
import { normalizeApiUrl } from "./api-url.js";

const CONFIG_DIRECTORY_MODE = 0o700;
const CONFIG_FILE_MODE = 0o600;
const CONFIG_FILENAME = "config.json";
const LOCK_DIRECTORY_MODE = 0o700;
const LOCK_RETRY_MILLISECONDS = 10;
const LOCK_TIMEOUT_MILLISECONDS = 10_000;
const LOCK_HEARTBEAT_INTERVAL_MILLISECONDS = 100;
const LOCK_STALE_MILLISECONDS = 1_000;
const TRANSACTION_VERSION = 1;
const configSchema = z
  .object({ apiUrl: z.string().transform(normalizeApiUrl) })
  .strict();
const lockOwnerSchema = z.object({
  pid: z.number().int().positive(),
  token: z.string().uuid(),
});
const transactionSchema = z.object({
  version: z.literal(TRANSACTION_VERSION),
  operation: z.enum(["set", "unset"]),
  phase: z.enum(["prepared", "committed"]),
  hadExisting: z.boolean(),
});

export interface StoredConfig {
  apiUrl: string;
}

export interface ConfigStoreHooks {
  beforeReplace?(): void | Promise<void>;
  beforeDirectorySync?(): void | Promise<void>;
  beforeHeartbeat?(): void | Promise<void>;
  afterHeartbeat?(): void | Promise<void>;
  afterLockQuarantined?(lockPath: string): void | Promise<void>;
  afterLockContentionObserved?(): void | Promise<void>;
}

type ConfigLockLease = {
  assertHealthy(): Promise<void>;
  release(): Promise<void>;
};

type Transaction = z.infer<typeof transactionSchema>;
type TransactionPaths = {
  journal: string;
  journalNext: string;
  backup: string;
  temporary: string;
};

export class ConfigStore {
  readonly configDirectory: string;
  readonly configPath: string;
  readonly #lockPath: string;
  readonly #hooks: ConfigStoreHooks;
  readonly #lockTimeoutMilliseconds: number;
  readonly #lockHeartbeatIntervalMilliseconds: number;
  readonly #lockStaleMilliseconds: number;

  constructor(
    options: {
      configDirectory?: string;
      hooks?: ConfigStoreHooks;
      lockTimeoutMilliseconds?: number;
      lockHeartbeatIntervalMilliseconds?: number;
      lockStaleMilliseconds?: number;
    } = {},
  ) {
    this.configDirectory =
      options.configDirectory ?? envPaths("openpage").config;
    this.configPath = path.join(this.configDirectory, CONFIG_FILENAME);
    this.#lockPath = path.join(
      this.configDirectory,
      `.${CONFIG_FILENAME}.lock`,
    );
    this.#hooks = options.hooks ?? {};
    this.#lockTimeoutMilliseconds =
      options.lockTimeoutMilliseconds ?? LOCK_TIMEOUT_MILLISECONDS;
    this.#lockHeartbeatIntervalMilliseconds =
      options.lockHeartbeatIntervalMilliseconds ??
      LOCK_HEARTBEAT_INTERVAL_MILLISECONDS;
    this.#lockStaleMilliseconds =
      options.lockStaleMilliseconds ?? LOCK_STALE_MILLISECONDS;
  }

  async read(): Promise<StoredConfig | null> {
    if (!(await directoryExists(this.configDirectory))) {
      return null;
    }
    return this.#withLock(async (lock) => {
      await this.#recoverInterruptedTransactions();
      await lock.assertHealthy();
      return this.#readCanonical();
    }, "read");
  }

  async setApiUrl(value: string): Promise<StoredConfig> {
    const config = configSchema.parse({ apiUrl: value });
    await this.#ensureDirectory();
    return this.#withLock(async (lock) => {
      await this.#recoverInterruptedTransactions();
      await lock.assertHealthy();
      const paths = this.#transactionPaths(randomUUID());
      const hadExisting = await fileExists(this.configPath);
      let transaction: Transaction = {
        version: TRANSACTION_VERSION,
        operation: "set",
        phase: "prepared",
        hadExisting,
      };

      try {
        await writePrivateFile(
          paths.temporary,
          `${JSON.stringify(config, null, 2)}\n`,
        );
        await this.#writeTransaction(paths, transaction, true);
        if (hadExisting) {
          await link(this.configPath, paths.backup);
          await syncDirectory(this.configDirectory);
        }
        await this.#hooks.beforeReplace?.();
        await lock.assertHealthy();
        await rename(paths.temporary, this.configPath);
        await chmod(this.configPath, CONFIG_FILE_MODE);
        await this.#hooks.beforeDirectorySync?.();
        await lock.assertHealthy();
        await syncDirectory(this.configDirectory);
        await lock.assertHealthy();
        transaction = { ...transaction, phase: "committed" };
        await this.#writeTransaction(paths, transaction, false);
        await this.#cleanupTransaction(paths).catch(() => undefined);
        return config;
      } catch (error: unknown) {
        await this.#recoverTransaction(paths, transaction);
        throw error;
      }
    }, "write");
  }

  async unsetApiUrl(): Promise<boolean> {
    if (!(await directoryExists(this.configDirectory))) {
      return false;
    }
    return this.#withLock(async (lock) => {
      await this.#recoverInterruptedTransactions();
      await lock.assertHealthy();
      if ((await this.#readCanonical()) === null) {
        return false;
      }

      const paths = this.#transactionPaths(randomUUID());
      let transaction: Transaction = {
        version: TRANSACTION_VERSION,
        operation: "unset",
        phase: "prepared",
        hadExisting: true,
      };
      try {
        await this.#writeTransaction(paths, transaction, true);
        await link(this.configPath, paths.backup);
        await syncDirectory(this.configDirectory);
        await unlink(this.configPath);
        await this.#hooks.beforeDirectorySync?.();
        await lock.assertHealthy();
        await syncDirectory(this.configDirectory);
        await lock.assertHealthy();
        transaction = { ...transaction, phase: "committed" };
        await this.#writeTransaction(paths, transaction, false);
        await this.#cleanupTransaction(paths).catch(() => undefined);
        return true;
      } catch (error: unknown) {
        await this.#recoverTransaction(paths, transaction);
        throw error;
      }
    }, "remove");
  }

  async #readCanonical(): Promise<StoredConfig | null> {
    let content: string;
    try {
      content = await readFile(this.configPath, "utf8");
    } catch (error: unknown) {
      if (isFileSystemError(error, "ENOENT")) {
        return null;
      }
      throw error;
    }
    try {
      return configSchema.parse(JSON.parse(content));
    } catch (error: unknown) {
      throw new CliError(
        "CONFIG_INVALID",
        `Config file is not valid: ${this.configPath}`,
        { path: this.configPath },
        { cause: error },
      );
    }
  }

  async #ensureDirectory(): Promise<void> {
    try {
      await mkdir(this.configDirectory, {
        recursive: true,
        mode: CONFIG_DIRECTORY_MODE,
      });
      await chmod(this.configDirectory, CONFIG_DIRECTORY_MODE);
    } catch (error: unknown) {
      throw configIoError("create directory", error);
    }
  }

  async #withLock<T>(
    operation: (lock: ConfigLockLease) => Promise<T>,
    name: string,
  ): Promise<T> {
    let lock: ConfigLockLease | null = null;
    try {
      lock = await this.#acquireLock();
      return await operation(lock);
    } catch (error: unknown) {
      throw configIoError(name, error);
    } finally {
      await lock?.release();
    }
  }

  async #acquireLock(): Promise<ConfigLockLease> {
    const token = randomUUID();
    const startedAt = Date.now();
    while (true) {
      try {
        await mkdir(this.#lockPath, { mode: LOCK_DIRECTORY_MODE });
        try {
          await writePrivateFile(
            path.join(this.#lockPath, "owner.json"),
            `${JSON.stringify({ pid: process.pid, token })}\n`,
          );
        } catch (error: unknown) {
          await rm(this.#lockPath, { recursive: true, force: true });
          throw error;
        }
        return this.#startLockLease(token);
      } catch (error: unknown) {
        if (!isFileSystemError(error, "EEXIST")) {
          throw error;
        }
      }
      if (await this.#removeStaleLock()) {
        continue;
      }
      await this.#hooks.afterLockContentionObserved?.();
      if (Date.now() - startedAt >= this.#lockTimeoutMilliseconds) {
        throw new Error("Timed out waiting for another config operation.");
      }
      await delay(LOCK_RETRY_MILLISECONDS);
    }
  }

  async #removeStaleLock(): Promise<boolean> {
    if (!(await this.#isLockReclaimable(this.#lockPath))) {
      return false;
    }

    const quarantinePath = `${this.#lockPath}.reclaim.${randomUUID()}`;
    try {
      await rename(this.#lockPath, quarantinePath);
    } catch (error: unknown) {
      if (isFileSystemError(error, "ENOENT")) {
        return true;
      }
      throw error;
    }

    await this.#hooks.afterLockQuarantined?.(quarantinePath);

    if (!(await this.#isLockReclaimable(quarantinePath))) {
      try {
        await rename(quarantinePath, this.#lockPath);
      } catch (error: unknown) {
        if (
          !isFileSystemError(error, "EEXIST") &&
          !isFileSystemError(error, "ENOTEMPTY")
        ) {
          throw error;
        }
        await rm(quarantinePath, { recursive: true, force: true });
      }
      return false;
    }
    await rm(quarantinePath, { recursive: true, force: true });
    return true;
  }

  async #isLockReclaimable(lockPath: string): Promise<boolean> {
    const ownerSnapshot = await readLockSnapshot(lockPath);
    if (ownerSnapshot !== null) {
      const isExpired =
        Date.now() - ownerSnapshot.modifiedAtMilliseconds >=
        this.#lockStaleMilliseconds;
      return isExpired || !isProcessAlive(ownerSnapshot.owner.pid);
    }
    try {
      const lockStats = await stat(lockPath);
      return Date.now() - lockStats.mtimeMs >= this.#lockStaleMilliseconds;
    } catch (error: unknown) {
      return isFileSystemError(error, "ENOENT");
    }
  }

  #startLockLease(token: string): ConfigLockLease {
    const ownerPath = path.join(this.#lockPath, "owner.json");
    let isStopped = false;
    let heartbeatFailure: unknown;
    let heartbeatTimer: NodeJS.Timeout;
    let heartbeatInFlight: Promise<void> | null = null;

    const performHeartbeat = async (): Promise<void> => {
      await this.#hooks.beforeHeartbeat?.();
      const ownerFile = await open(ownerPath, "r+");
      try {
        const owner = lockOwnerSchema.parse(
          JSON.parse(await ownerFile.readFile("utf8")),
        );
        if (owner.token !== token) {
          throw new Error("Config lock ownership was lost.");
        }
        const now = new Date();
        await ownerFile.utimes(now, now);
      } finally {
        await ownerFile.close();
      }
      await this.#hooks.afterHeartbeat?.();
    };

    const runHeartbeat = async (): Promise<void> => {
      if (heartbeatFailure !== undefined) {
        throw heartbeatFailure;
      }
      heartbeatInFlight ??= performHeartbeat()
        .catch((error: unknown) => {
          heartbeatFailure = error;
          throw error;
        })
        .finally(() => {
          heartbeatInFlight = null;
        });
      await heartbeatInFlight;
    };

    const scheduleHeartbeat = (): void => {
      if (isStopped || heartbeatFailure !== undefined) {
        return;
      }
      heartbeatTimer = setTimeout(() => {
        void runHeartbeat()
          .finally(scheduleHeartbeat)
          .catch(() => undefined);
      }, this.#lockHeartbeatIntervalMilliseconds);
      heartbeatTimer.unref();
    };
    scheduleHeartbeat();

    return {
      assertHealthy: runHeartbeat,
      release: async () => {
        isStopped = true;
        clearTimeout(heartbeatTimer);
        await heartbeatInFlight?.catch(() => undefined);
        const owner = await readLockOwner(this.#lockPath);
        if (owner?.token === token) {
          await rm(this.#lockPath, { recursive: true, force: true });
        }
      },
    };
  }

  async #writeTransaction(
    paths: TransactionPaths,
    transaction: Transaction,
    isInitial: boolean,
  ): Promise<void> {
    const destination = isInitial ? paths.journal : paths.journalNext;
    await writePrivateFile(destination, `${JSON.stringify(transaction)}\n`);
    if (!isInitial) {
      await rename(paths.journalNext, paths.journal);
    }
    await syncDirectory(this.configDirectory);
  }

  async #recoverInterruptedTransactions(): Promise<void> {
    const entries = await readdir(this.configDirectory);
    const transactionPattern =
      /^\.config\.json\.([0-9a-f-]{36})\.transaction\.json$/u;
    for (const entry of entries.sort()) {
      const id = transactionPattern.exec(entry)?.[1];
      if (id === undefined) {
        continue;
      }
      const paths = this.#transactionPaths(id);
      let transaction: Transaction;
      try {
        transaction = transactionSchema.parse(
          JSON.parse(await readFile(paths.journal, "utf8")),
        );
      } catch (error: unknown) {
        throw configIoError("recover interrupted config operation", error);
      }
      await this.#recoverTransaction(paths, transaction);
    }
    await this.#cleanupOrphanFiles(entries);
  }

  async #recoverTransaction(
    paths: TransactionPaths,
    transaction: Transaction,
  ): Promise<void> {
    if (transaction.phase === "prepared") {
      if (transaction.hadExisting && (await fileExists(paths.backup))) {
        await unlinkIfPresent(this.configPath);
        await rename(paths.backup, this.configPath);
        await chmod(this.configPath, CONFIG_FILE_MODE);
      } else if (!transaction.hadExisting) {
        await unlinkIfPresent(this.configPath);
      }
      await syncDirectory(this.configDirectory);
    }
    await this.#cleanupTransaction(paths);
  }

  async #cleanupTransaction(paths: TransactionPaths): Promise<void> {
    await Promise.all([
      unlinkIfPresent(paths.temporary),
      unlinkIfPresent(paths.backup),
      unlinkIfPresent(paths.journalNext),
      unlinkIfPresent(paths.journal),
    ]);
    await syncDirectoryIgnoringUnsupported(this.configDirectory);
  }

  async #cleanupOrphanFiles(entries: readonly string[]): Promise<void> {
    const orphanPattern =
      /^\.config\.json\.[0-9a-f-]{36}\.(?:tmp|backup|transaction\.next)$/u;
    const legacyTombstonePattern = /^\.config\.json\..+\.tombstone$/u;
    await Promise.all(
      entries
        .filter(
          (entry) =>
            orphanPattern.test(entry) || legacyTombstonePattern.test(entry),
        )
        .map((entry) =>
          unlinkIfPresent(path.join(this.configDirectory, entry)),
        ),
    );
  }

  #transactionPaths(id: string): TransactionPaths {
    const prefix = path.join(this.configDirectory, `.${CONFIG_FILENAME}.${id}`);
    return {
      journal: `${prefix}.transaction.json`,
      journalNext: `${prefix}.transaction.next`,
      backup: `${prefix}.backup`,
      temporary: `${prefix}.tmp`,
    };
  }
}

async function writePrivateFile(
  filePath: string,
  content: string,
): Promise<void> {
  const file = await open(filePath, "wx", CONFIG_FILE_MODE);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function readLockOwner(
  lockPath: string,
): Promise<z.infer<typeof lockOwnerSchema> | null> {
  return (await readLockSnapshot(lockPath))?.owner ?? null;
}

async function readLockSnapshot(lockPath: string): Promise<{
  owner: z.infer<typeof lockOwnerSchema>;
  modifiedAtMilliseconds: number;
} | null> {
  let ownerFile;
  try {
    ownerFile = await open(path.join(lockPath, "owner.json"), "r");
    const owner = lockOwnerSchema.parse(
      JSON.parse(await ownerFile.readFile("utf8")),
    );
    const ownerStats = await ownerFile.stat();
    return { owner, modifiedAtMilliseconds: ownerStats.mtimeMs };
  } catch (error: unknown) {
    if (
      isFileSystemError(error, "ENOENT") ||
      error instanceof SyntaxError ||
      error instanceof z.ZodError
    ) {
      return null;
    }
    throw error;
  } finally {
    await ownerFile?.close();
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return isFileSystemError(error, "EPERM");
  }
}

async function syncDirectory(directory: string): Promise<void> {
  let directoryHandle;
  try {
    directoryHandle = await open(directory, "r");
    await directoryHandle.sync();
  } catch (error: unknown) {
    if (!isUnsupportedDirectorySync(error)) {
      throw error;
    }
  } finally {
    await directoryHandle?.close();
  }
}

async function syncDirectoryIgnoringUnsupported(
  directory: string,
): Promise<void> {
  try {
    await syncDirectory(directory);
  } catch (error: unknown) {
    if (!isUnsupportedDirectorySync(error)) {
      throw error;
    }
  }
}

async function directoryExists(directory: string): Promise<boolean> {
  try {
    const stats = await lstat(directory);
    if (!stats.isDirectory()) {
      throw Object.assign(new Error("Config path is not a directory"), {
        code: "ENOTDIR",
      });
    }
    return true;
  } catch (error: unknown) {
    if (isFileSystemError(error, "ENOENT")) {
      return false;
    }
    throw configIoError("inspect config directory", error);
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error: unknown) {
    if (isFileSystemError(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error: unknown) {
    if (!isFileSystemError(error, "ENOENT")) {
      throw error;
    }
  }
}

function configIoError(operation: string, cause: unknown): CliError {
  if (cause instanceof CliError) {
    return cause;
  }
  return new CliError(
    "CONFIG_IO_ERROR",
    `Could not ${operation} the CLI config.`,
    {},
    { cause },
  );
}

function isFileSystemError(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function isUnsupportedDirectorySync(error: unknown): boolean {
  return (
    isFileSystemError(error, "EINVAL") ||
    isFileSystemError(error, "ENOTSUP") ||
    isFileSystemError(error, "EISDIR")
  );
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}
