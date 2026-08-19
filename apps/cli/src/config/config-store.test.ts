import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    chmod: vi.fn(actual.chmod),
    mkdir: vi.fn(actual.mkdir),
    open: vi.fn(actual.open),
    readFile: vi.fn(actual.readFile),
    readdir: vi.fn(actual.readdir),
    rename: vi.fn(actual.rename),
    stat: vi.fn(actual.stat),
    unlink: vi.fn(actual.unlink),
  };
});

import { ConfigStore } from "./config-store.js";

const temporaryDirectories: string[] = [];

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
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) => {
      await import("node:fs/promises").then(({ rm }) =>
        rm(directory, { recursive: true, force: true }),
      );
    }),
  );
  vi.mocked(chmod).mockImplementation(
    (await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    )).chmod,
  );
  vi.mocked(mkdir).mockImplementation(
    (await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    )).mkdir,
  );
  vi.mocked(open).mockImplementation(
    (await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    )).open,
  );
  vi.mocked(readFile).mockImplementation(
    (await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    )).readFile,
  );
  vi.mocked(readdir).mockImplementation(
    (await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    )).readdir,
  );
  vi.mocked(rename).mockImplementation(
    (await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    )).rename,
  );
  vi.mocked(stat).mockImplementation(
    (await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    )).stat,
  );
  vi.mocked(unlink).mockImplementation(
    (await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    )).unlink,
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

  it("replaces the entire single-field config", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://first.example");
    await store.setApiUrl("https://second.example");
    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://second.example",
    });
  });

  it.each([
    ["malformed JSON", "{"],
    ["unknown fields", '{"apiUrl":"https://pages.example","token":"secret"}'],
    ["invalid URL", '{"apiUrl":"file:///tmp/server"}'],
  ])("rejects %s without silently ignoring it", async (_name, content) => {
    const { store } = await makeConfigStore();
    await import("node:fs/promises").then(({ mkdir }) =>
      mkdir(store.configDirectory, { recursive: true }),
    );
    await writeFile(store.configPath, content);
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      exitCode: 2,
    });
  });

  it("does not create a directory when unsetting a missing config", async () => {
    const { store } = await makeConfigStore();
    await expect(store.unsetApiUrl()).resolves.toBe(false);
    await expect(stat(store.configDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("removes the whole config and reports subsequent absence", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://pages.example");
    await expect(store.unsetApiUrl()).resolves.toBe(true);
    await expect(store.read()).resolves.toBeNull();
    await expect(store.unsetApiUrl()).resolves.toBe(false);
  });

  it("does not treat a malformed config as successfully unset", async () => {
    const { store } = await makeConfigStore();
    await import("node:fs/promises").then(({ mkdir }) =>
      mkdir(store.configDirectory, { recursive: true }),
    );
    await writeFile(store.configPath, "not-json");
    await expect(store.unsetApiUrl()).rejects.toMatchObject({
      code: "CONFIG_INVALID",
    });
    await expect(readFile(store.configPath, "utf8")).resolves.toBe("not-json");
  });

  it("preserves old bytes when replace fails before the commit", async () => {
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

  it("restores old bytes when directory sync fails during replace", async () => {
    const { store: initialStore } = await makeConfigStore();
    await initialStore.setApiUrl("https://old.example");
    const oldBytes = await readFile(initialStore.configPath);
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
    expect(await readFile(initialStore.configPath)).toEqual(oldBytes);
  });

  it("removes a newly created config when its directory sync fails", async () => {
    const { root } = await makeConfigStore();
    const failingStore = new ConfigStore({
      configDirectory: path.join(root, "new-config"),
      hooks: {
        beforeDirectorySync() {
          throw new Error("injected sync failure");
        },
      },
    });
    await expect(
      failingStore.setApiUrl("https://new.example"),
    ).rejects.toMatchObject({ code: "CONFIG_IO_ERROR" });
    await expect(failingStore.read()).resolves.toBeNull();
  });

  it("restores the config when directory sync fails during unset", async () => {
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
    await expect(failingStore.unsetApiUrl()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
    await expect(initialStore.read()).resolves.toEqual({
      apiUrl: "https://old.example",
    });
  });

  it("cleans an ignored post-commit tombstone on the next operation", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://pages.example");
    const tombstone = path.join(
      store.configDirectory,
      ".config.json.interrupted.tombstone",
    );
    await writeFile(tombstone, "old config");
    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://pages.example",
    });
    await expect(stat(tombstone)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports config read and directory inspection failures", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://pages.example");
    vi.mocked(readFile).mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
    vi.mocked(readdir).mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
  });

  it.each([
    ["directory creation", mkdir],
    ["directory permissions", chmod],
    ["temporary file creation", open],
  ])("reports %s failure without producing a config", async (_name, operation) => {
    const { store } = await makeConfigStore();
    vi.mocked(operation).mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    await expect(store.setApiUrl("https://pages.example")).rejects.toMatchObject(
      { code: "CONFIG_IO_ERROR" },
    );
    await expect(store.read()).resolves.toBeNull();
  });

  it("reports failure while checking whether an old config exists", async () => {
    const { store } = await makeConfigStore();
    vi.mocked(stat).mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    await expect(store.setApiUrl("https://pages.example")).rejects.toMatchObject(
      { code: "CONFIG_IO_ERROR" },
    );
  });

  it.each(["EINVAL", "ENOTSUP", "EISDIR"])(
    "accepts a platform that rejects directory fsync with %s",
    async (code) => {
      const { store } = await makeConfigStore();
      const actualOpen = (
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises",
        )
      ).open;
      vi.mocked(open)
        .mockImplementationOnce(actualOpen)
        .mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      await expect(store.setApiUrl("https://pages.example")).resolves.toEqual({
        apiUrl: "https://pages.example",
      });
    },
  );

  it("rolls back when replacing the staged file fails", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://old.example");
    const actualRename = (
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      )
    ).rename;
    vi.mocked(rename)
      .mockImplementationOnce(actualRename)
      .mockRejectedValueOnce(new Error("replace failed"))
      .mockImplementationOnce(actualRename);
    await expect(store.setApiUrl("https://new.example")).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://old.example",
    });
  });

  it("reports an unset rename failure and preserves the config", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://old.example");
    vi.mocked(rename).mockRejectedValueOnce(new Error("rename failed"));
    await expect(store.unsetApiUrl()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
    await expect(store.read()).resolves.toEqual({
      apiUrl: "https://old.example",
    });
  });

  it("treats tombstone cleanup failure after commit as removed", async () => {
    const { store } = await makeConfigStore();
    await store.setApiUrl("https://old.example");
    vi.mocked(unlink).mockRejectedValueOnce(new Error("cleanup failed"));
    await expect(store.unsetApiUrl()).resolves.toBe(true);
    await expect(store.read()).resolves.toBeNull();
  });

  it("reports failure to clean an old tombstone", async () => {
    const { store } = await makeConfigStore();
    await import("node:fs/promises").then(({ mkdir }) =>
      mkdir(store.configDirectory, { recursive: true }),
    );
    await writeFile(
      path.join(store.configDirectory, ".config.json.old.tombstone"),
      "old",
    );
    vi.mocked(unlink).mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    await expect(store.read()).rejects.toMatchObject({
      code: "CONFIG_IO_ERROR",
    });
  });
});
