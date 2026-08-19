import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  stat,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: vi.fn(actual.mkdir),
    open: vi.fn(actual.open),
    readFile: vi.fn(actual.readFile),
    stat: vi.fn(actual.stat),
    unlink: vi.fn(actual.unlink),
  };
});

import { ConfigStore } from "./config-store.js";

const roots: string[] = [];

afterEach(async () => {
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  vi.mocked(mkdir).mockImplementation(actual.mkdir);
  vi.mocked(open).mockImplementation(actual.open);
  vi.mocked(readFile).mockImplementation(actual.readFile);
  vi.mocked(stat).mockImplementation(actual.stat);
  vi.mocked(unlink).mockImplementation(actual.unlink);
  await Promise.all(
    roots
      .splice(0)
      .map((root) => actual.rm(root, { recursive: true, force: true })),
  );
});

describe("ConfigStore filesystem failures", () => {
  it("reports a lock creation failure without reading an unlocked config", async () => {
    const store = await storeWithExistingDirectory();
    vi.mocked(mkdir).mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
  });

  it("removes an incomplete lock when publishing its ownership fails", async () => {
    const store = await storeWithExistingDirectory();
    vi.mocked(open).mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
    await expect(
      stat(path.join(store.configDirectory, ".config.json.lock")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports an unexpected canonical read failure", async () => {
    const store = await storeWithConfig();
    vi.mocked(readFile).mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
  });

  it("reports an unexpected failure while inspecting a competing lock owner", async () => {
    const store = await storeWithExistingDirectory();
    await mkdir(path.join(store.configDirectory, ".config.json.lock"));
    const actual =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    vi.mocked(open).mockImplementation(async (target, flags, mode) => {
      if (String(target).endsWith("owner.json")) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
      return actual.open(target, flags, mode);
    });
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
  });

  it("reports an unexpected existing-config inspection failure", async () => {
    const store = await storeWithExistingDirectory();
    vi.mocked(stat).mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    await expect(
      store.setApiUrl("https://pages.example"),
    ).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
  });

  it("keeps a committed endpoint when transaction cleanup must be retried", async () => {
    const store = await storeWithConfig();
    vi.mocked(unlink).mockRejectedValueOnce(
      Object.assign(new Error("busy"), { code: "EBUSY" }),
    );
    await expect(store.setApiUrl("https://new.example")).resolves.toEqual({
      apiUrl: "https://new.example",
    });
    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://new.example",
    });
  });

  it("keeps a committed unset when transaction cleanup must be retried", async () => {
    const store = await storeWithConfig();
    vi.mocked(unlink).mockImplementationOnce(
      (
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises",
        )
      ).unlink,
    );
    vi.mocked(unlink).mockRejectedValueOnce(
      Object.assign(new Error("busy"), { code: "EBUSY" }),
    );
    await expect(store.unsetApiUrl()).resolves.toBe(true);
    await expect(store.read()).resolves.toBeNull();
  });

  it.each(["EINVAL", "ENOTSUP", "EISDIR"])(
    "accepts filesystems that report directory fsync as %s",
    async (errorCode) => {
      const store = await storeWithExistingDirectory();
      const actual =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises",
        );
      vi.mocked(open).mockImplementation(async (target, flags, mode) => {
        if (target === store.configDirectory && flags === "r") {
          throw Object.assign(new Error("unsupported"), { code: errorCode });
        }
        return actual.open(target, flags, mode);
      });
      await expect(store.setApiUrl("https://pages.example")).resolves.toEqual({
        apiUrl: "https://pages.example",
      });
    },
  );
});

async function storeWithExistingDirectory(): Promise<ConfigStore> {
  const root = await mkdtemp(path.join(tmpdir(), "openpage-config-errors-"));
  roots.push(root);
  const configDirectory = path.join(root, "config");
  await mkdir(configDirectory, { recursive: true });
  await chmod(configDirectory, 0o700);
  return new ConfigStore({ configDirectory });
}

async function storeWithConfig(): Promise<ConfigStore> {
  const store = await storeWithExistingDirectory();
  await store.setApiUrl("https://old.example");
  return store;
}
