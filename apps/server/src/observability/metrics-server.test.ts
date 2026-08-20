import { get } from "node:http";
import { createServer } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { ApplicationMetrics } from "./metrics.js";
import { MetricsServer } from "./metrics-server.js";

const openServers: MetricsServer[] = [];
afterEach(async () =>
  Promise.all(openServers.splice(0).map((server) => server.close())),
);

describe("MetricsServer", () => {
  it("serves only GET /metrics with the Prometheus content type", async () => {
    const port = await unusedPort();
    const server = new MetricsServer(new ApplicationMetrics().registry, port);
    openServers.push(server);
    await server.start();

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
    const server = new MetricsServer(
      new ApplicationMetrics().registry,
      address.port,
    );
    await expect(server.start()).rejects.toMatchObject({ code: "EADDRINUSE" });
    await server.close();
    await new Promise<void>((resolve, reject) =>
      blocker.close((error) =>
        error === undefined ? resolve() : reject(error),
      ),
    );
  });
});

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
