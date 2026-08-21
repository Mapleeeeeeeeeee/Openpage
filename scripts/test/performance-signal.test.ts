import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));

test(
  "public pnpm quick, full, and full verifier commands handle foreground-group INT and TERM without residues",
  { timeout: 120_000 },
  async () => {
    for (const scenario of ["quick", "full", "verify"] as const) {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        const isolatedRoot = await mkdtemp(
          path.join(os.tmpdir(), "page-performance-signal-"),
        );
        const tempDirectory = path.join(isolatedRoot, "tmp");
        const resultsDirectory = path.join(tempDirectory, "results");
        const readyFile = path.join(tempDirectory, "ready.json");
        await mkdir(resultsDirectory, { recursive: true });
        const rootsBefore = await ownedPerformanceRoots(tempDirectory);
        const command =
          scenario === "verify" ? "perf:full:verify" : `perf:${scenario}`;
        const child = spawn("pnpm", [command], {
          cwd: workspaceRoot,
          detached: true,
          env: {
            ...process.env,
            NODE_ENV: "test",
            PERF_TEST_RESULTS_DIR: resultsDirectory,
            PERF_TEST_READY_FILE: readyFile,
            TMPDIR: tempDirectory,
            TMP: tempDirectory,
            TEMP: tempDirectory,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        const progress = waitForProgress(child.stderr);
        await progress;
        if (child.pid === undefined) throw new Error("pnpm child has no pid");
        process.kill(-child.pid, signal);
        const exited = await waitForExit(child);
        assert.equal(exited.code, signal === "SIGINT" ? 130 : 143);
        assert.equal(exited.signal, null);
        assert.match(stderr, /\[perf\] start /u);
        assert.match(stderr, new RegExp(`\\[perf\\] shutdown ${signal}`, "u"));
        assert.doesNotMatch(stdout, /\[perf\]/u);
        assert.match(
          stdout,
          new RegExp(
            `Performance (quick|full)-v1: incomplete; 0 workloads; 0 warnings\\n\\[ELIFECYCLE\\] Command failed with exit code ${signal === "SIGINT" ? 130 : 143}\\.\\n$`,
            "u",
          ),
        );
        await waitForCleanup(rootsBefore, resultsDirectory, tempDirectory);
        const latest = JSON.parse(
          await readFile(path.join(resultsDirectory, "latest.json"), "utf8"),
        ) as {
          status: string;
          cleanup: {
            childExited: boolean;
            listenersClosed: boolean;
            tempRootRemoved: boolean;
            residueBytes: number;
            workloadRootCount: number;
            workloadRootsRemoved: boolean;
            runLockReleased: boolean;
          };
        };
        assert.equal(latest.status, "incomplete");
        assert.deepEqual(latest.cleanup, {
          childExited: true,
          listenersClosed: true,
          tempRootRemoved: true,
          residueBytes: 0,
          workloadRootCount: 1,
          workloadRootsRemoved: true,
          runLockReleased: true,
        });
        const ready = JSON.parse(await readFile(readyFile, "utf8")) as {
          managementUrl: string;
          artifactUrl: string;
          metricsUrl: string;
        };
        for (const url of [
          ready.managementUrl,
          ready.artifactUrl,
          ready.metricsUrl,
        ])
          await assertPortCanRebind(url);
        await rm(isolatedRoot, { recursive: true, force: true });
      }
    }
  },
);

async function ownedPerformanceRoots(
  tempDirectory: string,
): Promise<Set<string>> {
  const roots = new Set<string>();
  for (const name of await readdir(tempDirectory)) {
    if (!name.startsWith("page-performance-")) continue;
    const root = path.join(tempDirectory, name);
    try {
      const marker = JSON.parse(
        await readFile(
          path.join(root, ".performance-harness-owner.json"),
          "utf8",
        ),
      ) as { kind?: unknown; rootName?: unknown };
      if (
        marker.kind === "page-performance-root-v1" &&
        marker.rootName === name
      )
        roots.add(root);
    } catch {
      // Roots without our exact marker are not owned by this test.
    }
  }
  return roots;
}

async function waitForCleanup(
  rootsBefore: Set<string>,
  resultsDirectory: string,
  tempDirectory: string,
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const rootsAfter = await ownedPerformanceRoots(tempDirectory);
    const newRoots = [...rootsAfter].filter((root) => !rootsBefore.has(root));
    const lockExists = await exists(
      path.join(resultsDirectory, ".benchmark.lock"),
    );
    if (newRoots.length === 0 && !lockExists) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Signalled performance command left an owned root or lock");
}

function waitForProgress(stderr: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () => finish(new Error(`No workload progress received: ${output}`)),
      30_000,
    );
    const onData = (chunk: string): void => {
      output += chunk;
      if (/\[perf\] start /u.test(output)) finish(null);
    };
    const finish = (error: Error | null): void => {
      clearTimeout(timer);
      stderr.off("data", onData);
      if (error === null) resolve();
      else reject(error);
    };
    stderr.on("data", onData);
  });
}

function waitForExit(
  child: ReturnType<typeof spawn>,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Signalled performance command did not exit")),
      30_000,
    );
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function assertPortCanRebind(url: string): Promise<void> {
  const parsed = new URL(url);
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(parsed.port), parsed.hostname, resolve);
  });
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error === undefined ? resolve() : reject(error))),
  );
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch (error: unknown) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

function hasCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}
