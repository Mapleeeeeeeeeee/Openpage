import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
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
const configSchema = z
  .object({
    apiUrl: z.string().transform(normalizeApiUrl),
  })
  .strict();

export interface StoredConfig {
  apiUrl: string;
}

export interface ConfigStoreHooks {
  beforeReplace?(): void | Promise<void>;
  beforeDirectorySync?(): void | Promise<void>;
}

export class ConfigStore {
  readonly configDirectory: string;
  readonly configPath: string;
  readonly #hooks: ConfigStoreHooks;

  constructor(options: {
    configDirectory?: string;
    hooks?: ConfigStoreHooks;
  } = {}) {
    this.configDirectory =
      options.configDirectory ?? envPaths("openpage").config;
    this.configPath = path.join(this.configDirectory, CONFIG_FILENAME);
    this.#hooks = options.hooks ?? {};
  }

  async read(): Promise<StoredConfig | null> {
    await this.#cleanupTombstones();

    let content: string;
    try {
      content = await readFile(this.configPath, "utf8");
    } catch (error) {
      if (isFileSystemError(error, "ENOENT")) {
        return null;
      }
      throw configIoError("read", error);
    }

    try {
      return configSchema.parse(JSON.parse(content));
    } catch (error) {
      throw new CliError(
        2,
        "CONFIG_INVALID",
        `Config file is not valid: ${this.configPath}`,
        { path: this.configPath },
        { cause: error },
      );
    }
  }

  async setApiUrl(value: string): Promise<StoredConfig> {
    const config = configSchema.parse({ apiUrl: value });
    await this.#ensureDirectory();
    await this.#cleanupTombstones();

    const suffix = randomUUID();
    const temporaryPath = path.join(
      this.configDirectory,
      `.${CONFIG_FILENAME}.${suffix}.tmp`,
    );
    const backupPath = this.#tombstonePath(suffix);
    let hasBackup = false;

    try {
      const temporaryFile = await open(
        temporaryPath,
        "wx",
        CONFIG_FILE_MODE,
      );
      try {
        await temporaryFile.writeFile(`${JSON.stringify(config, null, 2)}\n`);
        await temporaryFile.sync();
      } finally {
        await temporaryFile.close();
      }

      await this.#hooks.beforeReplace?.();
      if (await fileExists(this.configPath)) {
        await rename(this.configPath, backupPath);
        hasBackup = true;
      }

      try {
        await rename(temporaryPath, this.configPath);
        await chmod(this.configPath, CONFIG_FILE_MODE);
        await this.#syncDirectory();
      } catch (error) {
        await unlinkIfPresent(this.configPath);
        if (hasBackup) {
          await rename(backupPath, this.configPath);
          await this.#syncDirectoryIgnoringUnsupported();
        }
        throw error;
      }

      if (hasBackup) {
        try {
          await unlinkIfPresent(backupPath);
          await this.#syncDirectoryIgnoringUnsupported();
        } catch {
          // The new config is already durable at the canonical path. A backup
          // tombstone is not loaded and is cleaned by the next operation.
        }
      }

      return config;
    } catch (error) {
      await unlinkIfPresent(temporaryPath);
      throw configIoError("write", error);
    }
  }

  async unsetApiUrl(): Promise<boolean> {
    const existing = await this.read();
    if (existing === null) {
      return false;
    }

    const tombstonePath = this.#tombstonePath(randomUUID());
    try {
      await rename(this.configPath, tombstonePath);
    } catch (error) {
      throw configIoError("remove", error);
    }

    try {
      await this.#syncDirectory();
    } catch (error) {
      try {
        await rename(tombstonePath, this.configPath);
        await this.#syncDirectoryIgnoringUnsupported();
      } catch (rollbackError) {
        throw configIoError("restore after failed remove", rollbackError);
      }
      throw configIoError("remove", error);
    }

    try {
      await unlink(tombstonePath);
      await this.#syncDirectoryIgnoringUnsupported();
    } catch {
      // The rename is the commit point. A leftover tombstone is ignored by the
      // loader and removed by the next config operation.
    }

    return true;
  }

  async #ensureDirectory(): Promise<void> {
    try {
      await mkdir(this.configDirectory, {
        recursive: true,
        mode: CONFIG_DIRECTORY_MODE,
      });
      await chmod(this.configDirectory, CONFIG_DIRECTORY_MODE);
    } catch (error) {
      throw configIoError("create directory", error);
    }
  }

  async #cleanupTombstones(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.configDirectory);
    } catch (error) {
      if (isFileSystemError(error, "ENOENT")) {
        return;
      }
      throw configIoError("inspect directory", error);
    }

    const tombstonePrefix = `.${CONFIG_FILENAME}.`;
    try {
      await Promise.all(
        entries
          .filter(
            (entry) =>
              entry.startsWith(tombstonePrefix) &&
              entry.endsWith(".tombstone"),
          )
          .map(async (entry) => {
            await unlinkIfPresent(path.join(this.configDirectory, entry));
          }),
      );
    } catch (error) {
      throw configIoError("clean config directory", error);
    }
  }

  #tombstonePath(suffix: string): string {
    return path.join(
      this.configDirectory,
      `.${CONFIG_FILENAME}.${suffix}.tombstone`,
    );
  }

  async #syncDirectory(): Promise<void> {
    await this.#hooks.beforeDirectorySync?.();
    await syncDirectory(this.configDirectory);
  }

  async #syncDirectoryIgnoringUnsupported(): Promise<void> {
    try {
      await syncDirectory(this.configDirectory);
    } catch (error) {
      if (!isUnsupportedDirectorySync(error)) {
        throw error;
      }
    }
  }
}

async function syncDirectory(directory: string): Promise<void> {
  let directoryHandle;
  try {
    directoryHandle = await open(directory, "r");
    await directoryHandle.sync();
  } catch (error) {
    if (!isUnsupportedDirectorySync(error)) {
      throw error;
    }
  } finally {
    await directoryHandle?.close();
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (isFileSystemError(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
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
    2,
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
