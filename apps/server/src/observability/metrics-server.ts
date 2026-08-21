import { createServer, type Server } from "node:http";

import type { Registry } from "prom-client";

export class MetricsServerClosedError extends Error {
  public constructor() {
    super("Cannot start a closed metrics server");
    this.name = "MetricsServerClosedError";
  }
}

export type MetricsServerOptions = {
  host: string;
  port: number;
};

export class MetricsServer {
  readonly #registry: Registry;
  readonly #host: string;
  readonly #port: number;
  #server: Server | null = null;
  #startPromise: Promise<void> | null = null;
  #closePromise: Promise<void> | null = null;
  #closed = false;

  public constructor(registry: Registry, options: MetricsServerOptions) {
    this.#registry = registry;
    this.#host = options.host;
    this.#port = options.port;
  }

  public address(): ReturnType<Server["address"]> {
    return this.#server?.address() ?? null;
  }

  public async start(): Promise<void> {
    if (this.#closed) throw new MetricsServerClosedError();
    if (this.#server?.listening === true) return;
    if (this.#startPromise !== null) return await this.#startPromise;
    const server = createServer(async (request, response) => {
      if (request.url !== "/metrics") {
        response.writeHead(404, {
          "content-type": "text/plain; charset=utf-8",
        });
        response.end("Not Found\n");
        return;
      }
      if (request.method !== "GET") {
        response.writeHead(405, {
          allow: "GET",
          "content-type": "text/plain; charset=utf-8",
        });
        response.end("Method Not Allowed\n");
        return;
      }
      try {
        const body = await this.#registry.metrics();
        response.writeHead(200, { "content-type": this.#registry.contentType });
        response.end(body);
      } catch {
        response.writeHead(500, {
          "content-type": "text/plain; charset=utf-8",
        });
        response.end("Metrics collection failed\n");
      }
    });
    this.#server = server;
    const startPromise = new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.#port, this.#host);
    });
    this.#startPromise = startPromise;
    try {
      await startPromise;
    } catch (error: unknown) {
      if (this.#server === server) this.#server = null;
      server.close();
      throw error;
    } finally {
      if (this.#startPromise === startPromise) this.#startPromise = null;
    }
  }

  public async close(): Promise<void> {
    this.#closed = true;
    if (this.#closePromise !== null) return await this.#closePromise;
    const closePromise = (async () => {
      const startPromise = this.#startPromise;
      if (startPromise !== null) await startPromise.catch(() => undefined);
      const server = this.#server;
      if (server === null) return;
      this.#server = null;
      await new Promise<void>((resolve, reject) => {
        server.close((error) =>
          error === undefined ? resolve() : reject(error),
        );
      });
    })();
    this.#closePromise = closePromise;
    try {
      await closePromise;
    } finally {
      if (this.#closePromise === closePromise) this.#closePromise = null;
    }
  }
}
