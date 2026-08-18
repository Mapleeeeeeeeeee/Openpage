import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmod,
  lstat,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

type ServiceClock = {
  now(): Date;
};

export type QaMutableClock = ServiceClock & {
  setNow(timestamp: string):
    | { kind: "updated"; now: string }
    | { kind: "backward"; current: string };
};

export type RetentionQaReadyState = {
  schemaVersion: 1;
  runId: string;
  pid: number;
  startedAt: string;
  clockNow: string;
  managementOrigin: string;
  artifactOrigin: string;
  artifactPublicBaseUrl: string;
  controlOrigin: string;
  controlToken: string;
  dataDirectory: string;
  databasePath: string;
  artifactsDirectory: string;
};

export type OwnedRetentionQaRunDirectory = {
  path: string;
  runId: string;
  device: number;
  inode: number;
  canonicalTemporaryDirectory: string;
  ownershipMarkerPath: string;
};

export type ControlLogger = {
  error(context: Readonly<Record<string, unknown>>, message: string): void;
};

export type RetentionQaControlServer = {
  readonly server: ReturnType<typeof createServer>;
  listen(): Promise<string>;
  close(): Promise<void>;
};

export type OwnershipMarkerPublisher = (
  markerPath: string,
  runId: string,
) => Promise<void>;

export type ReadyPublicationSeam = {
  beforeRename(paths: {
    pendingFilePath: string;
    readyFilePath: string;
  }): Promise<void>;
  cleanupPendingFile?(pendingFilePath: string): Promise<void>;
};

const CONTROL_HOST = "127.0.0.1";
const MAX_CONTROL_BODY_BYTES = 1_024;
const RUN_DIRECTORY_PREFIX = "static-html-retention-qa-";
const OWNERSHIP_MARKER_NAME = ".retention-qa-owner.json";
const READY_FILE_NAME = "ready.json";
const CANONICAL_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const BEARER_PATTERN = /^Bearer ([A-Za-z0-9_-]+)$/u;
export const RETENTION_QA_LISTENER_DRAIN_TIMEOUT_MILLISECONDS = 500;

const CONTROL_MESSAGES = {
  unauthorized: "A valid control bearer token is required",
  invalidClock: "Control request must contain only a canonical UTC now timestamp",
  invalidSweep: "Control request must contain only an empty JSON object",
  backward: "Clock cannot move backward",
  busy: "Another control operation is already in progress",
  oversized: "Control request body must not exceed 1024 bytes",
  sweepFailed: "Retention sweep failed",
  notFound: "Control route not found",
} as const;

export class MonotonicQaClock implements QaMutableClock {
  #currentTimestamp: string;

  public constructor(initialTimestamp: string) {
    if (!isCanonicalUtcTimestamp(initialTimestamp)) {
      throw new TypeError("Initial clock value must be a canonical UTC timestamp");
    }
    this.#currentTimestamp = initialTimestamp;
  }

  public now(): Date {
    return new Date(this.#currentTimestamp);
  }

  public setNow(timestamp: string):
    | { kind: "updated"; now: string }
    | { kind: "backward"; current: string } {
    if (!isCanonicalUtcTimestamp(timestamp)) {
      throw new TypeError("Clock value must be a canonical UTC timestamp");
    }
    if (timestamp < this.#currentTimestamp) {
      return { kind: "backward", current: this.#currentTimestamp };
    }
    this.#currentTimestamp = timestamp;
    return { kind: "updated", now: this.#currentTimestamp };
  }
}

export class SingleFlightControlCoordinator {
  #activeOperation: Promise<unknown> | null = null;

  public async run<T>(operation: () => Promise<T> | T): Promise<
    | { kind: "completed"; value: T }
    | { kind: "busy" }
  > {
    if (this.#activeOperation !== null) {
      return { kind: "busy" };
    }

    const activeOperation = Promise.resolve().then(operation);
    this.#activeOperation = activeOperation;
    try {
      return { kind: "completed", value: await activeOperation };
    } finally {
      if (this.#activeOperation === activeOperation) {
        this.#activeOperation = null;
      }
    }
  }

  /** Resolves after the current control mutation settles; it does not block future operations. */
  public async waitForIdle(): Promise<void> {
    await this.#activeOperation?.then(
      () => undefined,
      () => undefined,
    );
  }
}

export function generateControlToken(): string {
  return randomBytes(32).toString("base64url");
}

export function isCanonicalUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !CANONICAL_UTC_PATTERN.test(value)) {
    return false;
  }
  const timestamp = new Date(value);
  return !Number.isNaN(timestamp.getTime()) && timestamp.toISOString() === value;
}

export function hasValidControlAuthorization(
  request: Pick<IncomingMessage, "headers" | "rawHeaders">,
  expectedToken: string,
): boolean {
  const authorizationHeaderCount = request.rawHeaders.reduce(
    (count, name, index) =>
      index % 2 === 0 && name.toLowerCase() === "authorization"
        ? count + 1
        : count,
    0,
  );
  if (authorizationHeaderCount !== 1) {
    return false;
  }

  const authorization = request.headers.authorization;
  if (typeof authorization !== "string") {
    return false;
  }
  const match = BEARER_PATTERN.exec(authorization);
  return match?.[1] !== undefined && tokensMatch(match[1], expectedToken);
}

export async function createOwnedRetentionQaRunDirectory(
  runId: string,
  markerPublisher: OwnershipMarkerPublisher = publishOwnershipMarker,
): Promise<OwnedRetentionQaRunDirectory> {
  const canonicalTemporaryDirectory = await realpath(tmpdir());
  const runDirectoryPath = await mkdtemp(
    path.join(canonicalTemporaryDirectory, RUN_DIRECTORY_PREFIX),
  );
  const initialDirectoryStats = await lstat(runDirectoryPath);
  try {
    await chmod(runDirectoryPath, 0o700);

    const directoryStats = await lstat(runDirectoryPath);
    if (
      !directoryStats.isDirectory() ||
      directoryStats.isSymbolicLink() ||
      directoryStats.dev !== initialDirectoryStats.dev ||
      directoryStats.ino !== initialDirectoryStats.ino
    ) {
      throw new Error("Retention QA run path is not an owned directory");
    }

    const ownershipMarkerPath = path.join(runDirectoryPath, OWNERSHIP_MARKER_NAME);
    await markerPublisher(ownershipMarkerPath, runId);

    return {
      path: runDirectoryPath,
      runId,
      device: directoryStats.dev,
      inode: directoryStats.ino,
      canonicalTemporaryDirectory,
      ownershipMarkerPath,
    };
  } catch (error: unknown) {
    try {
      await cleanupRunDirectoryAfterMarkerFailure({
        path: runDirectoryPath,
        runId,
        device: initialDirectoryStats.dev,
        inode: initialDirectoryStats.ino,
        canonicalTemporaryDirectory,
        ownershipMarkerPath: path.join(runDirectoryPath, OWNERSHIP_MARKER_NAME),
      });
    } catch (cleanupError: unknown) {
      throw new AggregateError(
        [error, cleanupError],
        "Retention QA run directory creation failed and the directory was preserved",
      );
    }
    throw error;
  }
}

/** Removes only the exact run directory created by createOwnedRetentionQaRunDirectory. */
export async function cleanupOwnedRetentionQaRunDirectory(
  ownedDirectory: OwnedRetentionQaRunDirectory,
): Promise<void> {
  await assertOwnedRunDirectoryIdentity(ownedDirectory);
  await assertOwnershipMarker(ownedDirectory, { allowMissing: false });
  await assertOwnedRunDirectoryIdentity(ownedDirectory);
  await rm(ownedDirectory.path, { recursive: true });
}

export async function publishRetentionQaReadyFile(
  ownedDirectory: OwnedRetentionQaRunDirectory,
  readyState: RetentionQaReadyState,
  publicationSeam?: ReadyPublicationSeam,
): Promise<string> {
  const readyFilePath = path.join(ownedDirectory.path, READY_FILE_NAME);
  const pendingFilePath = path.join(
    ownedDirectory.path,
    `.ready-${ownedDirectory.runId}-${process.pid}.pending`,
  );
  try {
    await writeSyncedExclusiveFile(
      pendingFilePath,
      `${JSON.stringify(readyState)}\n`,
      0o600,
    );
    await publicationSeam?.beforeRename({ pendingFilePath, readyFilePath });
    await rename(pendingFilePath, readyFilePath);
  } catch (error: unknown) {
    try {
      if (publicationSeam?.cleanupPendingFile === undefined) {
        await rm(pendingFilePath, { force: true });
      } else {
        await publicationSeam.cleanupPendingFile(pendingFilePath);
      }
    } catch (cleanupError: unknown) {
      throw new AggregateError(
        [error, cleanupError],
        "Retention QA ready publication failed and pending-file cleanup was incomplete",
      );
    }
    throw error;
  }

  const readyStats = await stat(readyFilePath);
  if (!readyStats.isFile() || (readyStats.mode & 0o777) !== 0o600) {
    throw new Error("Retention QA ready file permissions are not 0600");
  }
  return readyFilePath;
}

export function createRetentionQaControlServer(options: {
  clock: QaMutableClock;
  controlToken: string;
  sweep: () => Promise<unknown>;
  logger: ControlLogger;
  coordinator?: SingleFlightControlCoordinator;
  listenerDrainTimeoutMilliseconds?: number;
}): RetentionQaControlServer {
  const coordinator = options.coordinator ?? new SingleFlightControlCoordinator();
  let listenPromise: Promise<string> | null = null;
  let closePromise: Promise<void> | null = null;
  let isCloseRequested = false;
  const server = createServer((request, response) => {
    void handleControlRequest(request, response, {
      ...options,
      coordinator,
    }).catch((error: unknown) => {
      options.logger.error(
        { event: "retention_qa_control_request_failed", err: error },
        "Retention QA control request failed",
      );
      if (!response.headersSent) {
        sendError(response, 500, "CONTROL_REQUEST_FAILED", "Control request failed");
      } else {
        response.destroy(error instanceof Error ? error : undefined);
      }
    });
  });

  return {
    server,
    async listen() {
      if (isCloseRequested) {
        throw new Error("Cannot listen on a closed retention QA control server");
      }
      if (listenPromise === null) {
        listenPromise = listenOnControlHost(server);
      }
      return await listenPromise;
    },
    async close() {
      if (closePromise !== null) {
        return await closePromise;
      }
      isCloseRequested = true;
      const pendingClose = (async () => {
        if (listenPromise !== null) {
          await Promise.allSettled([listenPromise]);
        }
        await closeHttpServerWithinDrainPeriod(
          server,
          options.listenerDrainTimeoutMilliseconds,
        );
        await coordinator.waitForIdle();
      })();
      closePromise = pendingClose;
      return await pendingClose;
    },
  };
}

async function listenOnControlHost(
  server: ReturnType<typeof createServer>,
): Promise<string> {
  await new Promise<void>((resolve, reject) => {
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
    server.listen(0, CONTROL_HOST);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected the control listener to use a TCP address");
  }
  if (address.address !== CONTROL_HOST || address.family !== "IPv4") {
    throw new Error("Retention QA control listener must bind to 127.0.0.1 over IPv4");
  }
  return `http://${CONTROL_HOST}:${address.port}`;
}

/** Stops new connections, then force-closes incomplete HTTP requests after the drain period. */
export async function closeHttpServerWithinDrainPeriod(
  server: ReturnType<typeof createServer>,
  drainTimeoutMilliseconds = RETENTION_QA_LISTENER_DRAIN_TIMEOUT_MILLISECONDS,
): Promise<void> {
  if (!Number.isFinite(drainTimeoutMilliseconds) || drainTimeoutMilliseconds < 0) {
    throw new RangeError("Listener drain timeout must be a non-negative number");
  }
  if (!server.listening) {
    server.closeAllConnections();
    return;
  }

  const closePromise = new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
        return;
      }
      reject(error);
    });
  });
  const forceCloseTimer = setTimeout(() => {
    server.closeAllConnections();
  }, drainTimeoutMilliseconds);
  forceCloseTimer.unref();
  try {
    await closePromise;
  } finally {
    clearTimeout(forceCloseTimer);
  }
}

async function handleControlRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: {
    clock: QaMutableClock;
    controlToken: string;
    sweep: () => Promise<unknown>;
    logger: ControlLogger;
    coordinator: SingleFlightControlCoordinator;
  },
): Promise<void> {
  const route = routeFor(request.method, request.url);
  if (route === null) {
    request.resume();
    sendError(response, 404, "CONTROL_NOT_FOUND", CONTROL_MESSAGES.notFound);
    return;
  }
  if (!hasValidControlAuthorization(request, options.controlToken)) {
    request.pause();
    response.setHeader("Connection", "close");
    sendError(response, 401, "CONTROL_UNAUTHORIZED", CONTROL_MESSAGES.unauthorized);
    return;
  }

  if (route === "clock.get") {
    const body = await readControlBody(request);
    if (body.kind === "oversized") {
      response.setHeader("Connection", "close");
      sendError(response, 413, "CONTROL_PAYLOAD_TOO_LARGE", CONTROL_MESSAGES.oversized);
      return;
    }
    if (body.text !== "") {
      sendError(response, 400, "INVALID_CONTROL_INPUT", "Control request must not contain a body");
      return;
    }
    sendJson(response, 200, { now: options.clock.now().toISOString() });
    return;
  }

  if (!hasJsonMediaType(request.headers["content-type"])) {
    request.resume();
    sendError(
      response,
      400,
      "INVALID_CONTROL_INPUT",
      route === "clock.put" ? CONTROL_MESSAGES.invalidClock : CONTROL_MESSAGES.invalidSweep,
    );
    return;
  }

  const body = await readControlBody(request);
  if (body.kind === "oversized") {
    response.setHeader("Connection", "close");
    sendError(response, 413, "CONTROL_PAYLOAD_TOO_LARGE", CONTROL_MESSAGES.oversized);
    return;
  }
  const input = parseJsonObject(body.text);
  if (input === null) {
    sendError(
      response,
      400,
      "INVALID_CONTROL_INPUT",
      route === "clock.put" ? CONTROL_MESSAGES.invalidClock : CONTROL_MESSAGES.invalidSweep,
    );
    return;
  }

  if (route === "clock.put") {
    if (!isClockInput(input)) {
      sendError(response, 400, "INVALID_CONTROL_INPUT", CONTROL_MESSAGES.invalidClock);
      return;
    }
    const result = await options.coordinator.run(() => options.clock.setNow(input.now));
    if (result.kind === "busy") {
      sendError(response, 409, "CONTROL_BUSY", CONTROL_MESSAGES.busy);
      return;
    }
    if (result.value.kind === "backward") {
      sendError(response, 409, "CLOCK_CANNOT_MOVE_BACKWARD", CONTROL_MESSAGES.backward);
      return;
    }
    sendJson(response, 200, { now: result.value.now });
    return;
  }

  if (!isSweepInput(input)) {
    sendError(response, 400, "INVALID_CONTROL_INPUT", CONTROL_MESSAGES.invalidSweep);
    return;
  }

  let result:
    | { kind: "completed"; value: unknown }
    | { kind: "busy" };
  const sweepNow = options.clock.now().toISOString();
  try {
    result = await options.coordinator.run(options.sweep);
  } catch (error: unknown) {
    options.logger.error(
      { event: "retention_qa_sweep_failed", err: error },
      "Retention QA sweep failed",
    );
    sendError(response, 500, "SWEEP_FAILED", CONTROL_MESSAGES.sweepFailed);
    return;
  }
  if (result.kind === "busy") {
    sendError(response, 409, "CONTROL_BUSY", CONTROL_MESSAGES.busy);
    return;
  }
  sendJson(response, 200, { now: sweepNow, sweep: "completed" });
}

type ControlRoute = "clock.get" | "clock.put" | "sweep.post";

function routeFor(method: string | undefined, requestUrl: string | undefined): ControlRoute | null {
  if (method === "GET" && requestUrl === "/clock") {
    return "clock.get";
  }
  if (method === "PUT" && requestUrl === "/clock") {
    return "clock.put";
  }
  if (method === "POST" && requestUrl === "/sweep") {
    return "sweep.post";
  }
  return null;
}

function hasJsonMediaType(value: string | undefined): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

async function readControlBody(request: IncomingMessage): Promise<
  | { kind: "complete"; text: string }
  | { kind: "oversized" }
> {
  const chunks: Buffer[] = [];
  let byteLength = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    byteLength += buffer.byteLength;
    if (byteLength > MAX_CONTROL_BODY_BYTES) {
      return { kind: "oversized" };
    }
    chunks.push(buffer);
  }
  return { kind: "complete", text: Buffer.concat(chunks).toString("utf8") };
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

function isClockInput(input: Record<string, unknown>): input is { now: string } {
  const keys = Object.keys(input);
  return keys.length === 1 && keys[0] === "now" && isCanonicalUtcTimestamp(input.now);
}

function isSweepInput(input: Record<string, unknown>): boolean {
  return Object.keys(input).length === 0;
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.statusCode = statusCode;
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(`${JSON.stringify(body)}\n`);
}

function sendError(
  response: ServerResponse,
  statusCode: number,
  code: string,
  message: string,
): void {
  sendJson(response, statusCode, { error: { code, message } });
}

function tokensMatch(actualToken: string, expectedToken: string): boolean {
  const actualDigest = createHash("sha256").update(actualToken).digest();
  const expectedDigest = createHash("sha256").update(expectedToken).digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

async function publishOwnershipMarker(markerPath: string, runId: string): Promise<void> {
  await writeSyncedExclusiveFile(
    markerPath,
    `${JSON.stringify({ runId })}\n`,
    0o600,
  );
}

async function cleanupRunDirectoryAfterMarkerFailure(
  ownedDirectory: OwnedRetentionQaRunDirectory,
): Promise<void> {
  await assertOwnedRunDirectoryIdentity(ownedDirectory);
  await assertOwnershipMarker(ownedDirectory, { allowMissing: true });
  await assertOwnedRunDirectoryIdentity(ownedDirectory);
  await rm(ownedDirectory.path, { recursive: true });
}

async function assertOwnershipMarker(
  ownedDirectory: OwnedRetentionQaRunDirectory,
  options: { allowMissing: boolean },
): Promise<void> {
  try {
    const markerStats = await lstat(ownedDirectory.ownershipMarkerPath);
    if (!markerStats.isFile() || markerStats.isSymbolicLink()) {
      throw new Error("Retention QA ownership marker changed; preserving data");
    }
    const marker = parseOwnershipMarker(
      await readFile(ownedDirectory.ownershipMarkerPath, "utf8"),
    );
    if (marker.runId !== ownedDirectory.runId) {
      throw new Error("Retention QA ownership marker does not match; preserving data");
    }
  } catch (error: unknown) {
    if (options.allowMissing && isNodeErrorWithCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }
}

async function assertOwnedRunDirectoryIdentity(
  ownedDirectory: OwnedRetentionQaRunDirectory,
): Promise<void> {
  const directoryStats = await lstat(ownedDirectory.path);
  if (
    !directoryStats.isDirectory() ||
    directoryStats.isSymbolicLink() ||
    directoryStats.dev !== ownedDirectory.device ||
    directoryStats.ino !== ownedDirectory.inode
  ) {
    throw new Error("Retention QA run directory identity changed; preserving data");
  }
  const canonicalRunDirectory = await realpath(ownedDirectory.path);
  if (
    path.dirname(canonicalRunDirectory) !== ownedDirectory.canonicalTemporaryDirectory ||
    !path.basename(canonicalRunDirectory).startsWith(RUN_DIRECTORY_PREFIX)
  ) {
    throw new Error("Retention QA run directory left the canonical temp root; preserving data");
  }
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function writeSyncedExclusiveFile(
  filePath: string,
  contents: string,
  mode: number,
): Promise<void> {
  const file = await open(filePath, "wx", mode);
  try {
    await file.writeFile(contents, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
}

function parseOwnershipMarker(value: string): { runId: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      throw new Error("Retention QA ownership marker is invalid", { cause: error });
    }
    throw error;
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== 1 ||
    !("runId" in parsed) ||
    typeof parsed.runId !== "string"
  ) {
    throw new Error("Retention QA ownership marker is invalid");
  }
  return { runId: parsed.runId };
}
