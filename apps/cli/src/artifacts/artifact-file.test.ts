import { type BigIntStats, type ReadStream } from "node:fs";
import { mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  NodeArtifactFileFactory,
  descriptorPathForPlatform,
} from "./artifact-file.js";
import type { VerifiedArtifactHandle } from "./verified-file-handle.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { force: true, recursive: true });
    }),
  );
});

describe("verified artifact Blob factory", () => {
  it.each([
    ["linux", "/proc/self/fd/12"],
    ["darwin", "/dev/fd/12"],
    ["win32", null],
  ] as const)("selects the descriptor path for %s", (platform, expected) => {
    expect(descriptorPathForPlatform(12, platform)).toBe(expected);
  });

  it("opens a Blob through the verified POSIX descriptor", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "source.html");
    await writeFile(source, "verified");
    const handle = new TestHandle(await open(source, "r"));
    const lease = await new NodeArtifactFileFactory().openVerified(
      handle,
      "text/html",
      new AbortController().signal,
    );
    expect(await lease.blob.text()).toBe("verified");
    await lease.dispose();
    await handle.close();
  });

  it("copies only from the verified descriptor and removes fallback temp once", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "source.html");
    await writeFile(source, "verified");
    const handle = new TestHandle(await open(source, "r"));
    const lease = await new NodeArtifactFileFactory({
      descriptorPathForFd: () => null,
      tempParent: root,
    }).openVerified(handle, "text/html", new AbortController().signal);
    expect(await lease.blob.text()).toBe("verified");
    expect(await fallbackTemps(root)).toHaveLength(1);
    await lease.dispose();
    await lease.dispose();
    expect(await fallbackTemps(root)).toEqual([]);
    await handle.close();
  });

  it("removes fallback temp when the verified stream is aborted", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "source.html");
    await writeFile(source, "verified");
    const handle = new TestHandle(await open(source, "r"));
    const controller = new AbortController();
    controller.abort(new DOMException("stop", "AbortError"));
    await expect(
      new NodeArtifactFileFactory({
        descriptorPathForFd: () => null,
        tempParent: root,
      }).openVerified(handle, "text/html", controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(await fallbackTemps(root)).toEqual([]);
    await handle.close();
  });
});

class TestHandle implements VerifiedArtifactHandle {
  readonly #handle: Awaited<ReturnType<typeof open>>;

  constructor(handle: Awaited<ReturnType<typeof open>>) {
    this.#handle = handle;
  }

  get fd(): number {
    return this.#handle.fd;
  }

  stat(options: { bigint: true }): Promise<BigIntStats> {
    return this.#handle.stat(options);
  }

  createReadStream(options: {
    autoClose?: boolean;
    signal?: AbortSignal;
    start?: number;
  }): ReadStream {
    return this.#handle.createReadStream(options);
  }

  close(): Promise<void> {
    return this.#handle.close();
  }
}

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "artifact-file-test-"));
  roots.push(root);
  return root;
}

async function fallbackTemps(root: string): Promise<string[]> {
  return (await readdir(root)).filter((name) =>
    name.startsWith("openpage-file-"),
  );
}
