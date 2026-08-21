import { get } from "node:http";
import { createServer } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { ApplicationMetrics } from "./metrics.js";
import { MetricsServer, MetricsServerClosedError } from "./metrics-server.js";
import {
  ProcessSampler,
  type ProcessSamplerAdapters,
} from "./process-sampler.js";

const openServers: MetricsServer[] = [];
afterEach(async () =>
  Promise.all(openServers.splice(0).map((server) => server.close())),
);

describe("MetricsServer", () => {
  it("serves only GET /metrics with the Prometheus content type", async () => {
    const port = await unusedPort();
    const server = new MetricsServer(new ApplicationMetrics().registry, {
      host: "127.0.0.1",
      port,
    });
    openServers.push(server);
    await server.start();
    expect(server.address()).toMatchObject({
      address: "127.0.0.1",
      family: "IPv4",
      port,
    });

    const metrics = await request(port, "/metrics", "GET");
    expect(metrics.status).toBe(200);
    expect(metrics.contentType).toContain("text/plain");
    expect(metrics.body).toContain("page_mutation_queue_depth");
    expect((await request(port, "/metrics", "POST")).status).toBe(405);
    expect((await request(port, "/api/sites", "GET")).status).toBe(404);
  });

  it("fails startup when its exact loopback port is occupied", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve, reject) =>
      blocker.listen(0, "127.0.0.1", resolve).once("error", reject),
    );
    const address = blocker.address();
    if (address === null || typeof address === "string")
      throw new Error("Expected blocker port");
    const server = new MetricsServer(new ApplicationMetrics().registry, {
      host: "127.0.0.1",
      port: address.port,
    });
    await expect(server.start()).rejects.toMatchObject({ code: "EADDRINUSE" });
    await server.close();
    await new Promise<void>((resolve, reject) =>
      blocker.close((error) =>
        error === undefined ? resolve() : reject(error),
      ),
    );
  });

  it("publishes complete 10 and 60 second sampler windows through the loopback registry", async () => {
    const metrics = new ApplicationMetrics();
    const port = await unusedPort();
    const server = new MetricsServer(metrics.registry, {
      host: "127.0.0.1",
      port,
    });
    openServers.push(server);
    await server.start();

    let monotonic = 0;
    let cpu = { user: 0, system: 0 };
    let tick: (() => void) | null = null;
    const adapters: ProcessSamplerAdapters = {
      monotonicMicroseconds: () => monotonic,
      cpuUsage: (previous) =>
        previous === undefined
          ? { ...cpu }
          : {
              user: cpu.user - previous.user,
              system: cpu.system - previous.system,
            },
      memoryUsage: () => ({ rss: 4_096, heapUsed: 2_048 }),
      uptime: () => monotonic / 1_000_000,
      timer: {
        setInterval(callback) {
          tick = callback;
          return Symbol("sampler");
        },
        clearInterval() {
          tick = null;
        },
      },
      eventLoopDelay: {
        enable() {},
        disable() {},
        reset() {},
        mean: 1_000_000,
        percentile: () => 3_000_000,
      },
    };
    const sampler = new ProcessSampler(metrics, { adapters });
    sampler.start();
    const before = await request(port, "/metrics", "GET");
    expect(
      metric(before.body, "page_process_cpu_utilization_10s_available"),
    ).toBe(0);
    expect(
      metric(before.body, "page_process_cpu_utilization_60s_available"),
    ).toBe(0);

    for (let second = 1; second <= 60; second += 1) {
      monotonic = second * 1_000_000;
      cpu = { user: second * 500_000, system: second * 250_000 };
      if (tick === null) throw new Error("Expected sampler callback");
      tick();
    }

    const after = await request(port, "/metrics", "GET");
    expect(metric(after.body, "page_process_cpu_utilization_10s_ratio")).toBe(
      0.75,
    );
    expect(
      metric(after.body, "page_process_cpu_utilization_10s_available"),
    ).toBe(1);
    expect(metric(after.body, "page_process_cpu_utilization_60s_ratio")).toBe(
      0.75,
    );
    expect(
      metric(after.body, "page_process_cpu_utilization_60s_available"),
    ).toBe(1);
    expect(metric(after.body, "page_nodejs_event_loop_lag_seconds")).toBe(
      0.001,
    );
    expect(metric(after.body, "page_nodejs_event_loop_lag_p95_seconds")).toBe(
      0.003,
    );
    sampler.stop();
  });

  it("binds a configured wildcard host and releases the port on close", async () => {
    const port = await unusedPort();
    const server = new MetricsServer(new ApplicationMetrics().registry, {
      host: "0.0.0.0",
      port,
    });
    await server.start();
    await server.start();
    expect(server.address()).toMatchObject({
      address: "0.0.0.0",
      family: "IPv4",
      port,
    });
    expect((await request(port, "/metrics", "GET")).status).toBe(200);

    await server.close();
    await server.close();
    expect(server.address()).toBeNull();
    const rebound = createServer();
    await new Promise<void>((resolve, reject) =>
      rebound.listen(port, "0.0.0.0", resolve).once("error", reject),
    );
    await new Promise<void>((resolve, reject) =>
      rebound.close((error) =>
        error === undefined ? resolve() : reject(error),
      ),
    );
    await expect(server.start()).rejects.toBeInstanceOf(
      MetricsServerClosedError,
    );
  });

  it("finishes close requested while the listener is starting and leaves no bound port", async () => {
    const port = await unusedPort();
    const server = new MetricsServer(new ApplicationMetrics().registry, {
      host: "127.0.0.1",
      port,
    });

    const starting = server.start();
    const closing = server.close();
    await expect(starting).resolves.toBeUndefined();
    await expect(closing).resolves.toBeUndefined();

    const rebound = createServer();
    await new Promise<void>((resolve, reject) =>
      rebound.listen(port, "127.0.0.1", resolve).once("error", reject),
    );
    await new Promise<void>((resolve, reject) =>
      rebound.close((error) =>
        error === undefined ? resolve() : reject(error),
      ),
    );
    await expect(server.start()).rejects.toBeInstanceOf(
      MetricsServerClosedError,
    );
  });
});

function metric(exposition: string, name: string): number {
  const match = new RegExp(`^${name} ([0-9]+(?:\\.[0-9]+)?)$`, "mu").exec(
    exposition,
  );
  if (match?.[1] === undefined) throw new Error(`Missing metric ${name}`);
  return Number(match[1]);
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).once("error", reject),
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Expected port");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error === undefined ? resolve() : reject(error))),
  );
  return address.port;
}

async function request(
  port: number,
  path: string,
  method: string,
): Promise<{ status: number; contentType: string; body: string }> {
  return await new Promise((resolve, reject) => {
    const request = get(
      { host: "127.0.0.1", port, path, method },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            contentType: String(response.headers["content-type"] ?? ""),
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.once("error", reject);
    request.end();
  });
}
