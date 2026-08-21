import type { ServerResponse } from "node:http";

import fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import type { ArtifactAccessService } from "../services/artifact-access-service.js";
import type {
  HttpOperationRequest,
  RequestObserver,
} from "../observability/request-observer.js";
import type { ArtifactHttpOperation } from "../observability/metrics.js";
import type { ReadArtifact } from "../storage/artifact-reader.js";

type ArtifactRouteParams = {
  slug: string;
};

type ArtifactRequest = FastifyRequest<{
  Params: ArtifactRouteParams;
}>;

export type ArtifactControllerDependencies = {
  artifactAccessService: Pick<ArtifactAccessService, "resolve">;
  requestObserver: RequestObserver;
};

const ARTIFACT_SECURITY_HEADERS = {
  "cache-control": "no-cache",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
} as const;

const ARTIFACT_ROBOTS_POLICY = "noindex, nofollow, noarchive, nosnippet";
const ARTIFACT_ROBOTS_BODY = "User-agent: *\nDisallow: /\n";

export function registerArtifactRoutes(
  server: FastifyInstance,
  dependencies: ArtifactControllerDependencies,
): void {
  server.route({
    method: ["HEAD", "GET"],
    url: "/robots.txt",
    handler: async (request, reply) => {
      reply
        .type("text/plain; charset=utf-8")
        .header("content-length", Buffer.byteLength(ARTIFACT_ROBOTS_BODY));
      if (request.method === "HEAD") {
        await reply.send();
        return;
      }
      await reply.send(ARTIFACT_ROBOTS_BODY);
    },
  });
  server.route({
    method: ["HEAD", "GET"],
    url: "/s/:slug",
    handler: (request: ArtifactRequest, reply) =>
      redirectToSiteRoot(request, reply, dependencies),
  });
  server.route({
    method: ["HEAD", "GET"],
    url: "/s/:slug/*",
    handler: (request: ArtifactRequest, reply) =>
      serveArtifact(request, reply, dependencies),
  });
}

export function artifactOperationForRequest(
  request: HttpOperationRequest,
): ArtifactHttpOperation {
  const route = request.routeOptions.url;
  if (route === "/robots.txt") return "getRobotsPolicy";
  if (route === "/s/:slug") return "redirectArtifactRoot";
  if (route === "/s/:slug/*") return "getArtifact";
  return "artifactNotFound";
}

export function buildArtifactServer(
  dependencies: ArtifactControllerDependencies,
  options: FastifyServerOptions = {},
): FastifyInstance {
  const server = fastify({
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
    ...options,
    routerOptions: {
      ...options.routerOptions,
      onBadUrl: (_path, _request, response) => {
        setRawNoIndexHeader(response);
        dependencies.requestObserver.observeBadUrl(_request, response);
        response.statusCode = 400;
        response.end();
      },
    },
  });
  dependencies.requestObserver.register(server);
  server.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", String(request.id));
    setNoIndexHeader(reply);
  });
  server.setErrorHandler(async (error: unknown, request, reply) => {
    dependencies.requestObserver.noteError(request, {
      error,
      errorCode: "INTERNAL_ERROR",
      statusCode: 500,
      component: "artifact",
    });
    setNoIndexHeader(reply);
    await reply.code(500).send({ error: "Internal Server Error" });
  });
  server.setNotFoundHandler(async (_request, reply) => {
    await reply.code(404).send();
  });
  registerArtifactRoutes(server, dependencies);
  return server;
}

function setNoIndexHeader(reply: FastifyReply): void {
  reply.header("x-robots-tag", ARTIFACT_ROBOTS_POLICY);
}

function setRawNoIndexHeader(response: ServerResponse): void {
  response.setHeader("X-Robots-Tag", ARTIFACT_ROBOTS_POLICY);
}

async function redirectToSiteRoot(
  request: ArtifactRequest,
  reply: FastifyReply,
  dependencies: ArtifactControllerDependencies,
): Promise<void> {
  const artifact = await dependencies.artifactAccessService.resolve(
    request.params.slug,
    "",
  );
  if (artifact === null) {
    await sendNotFound(reply);
    return;
  }

  const destination = `/s/${encodeURIComponent(request.params.slug)}/`;
  const body = `<!doctype html><html><head><meta charset="utf-8"><title>Redirecting</title></head><body><a href="${destination}">Continue</a></body></html>`;

  reply.code(308).headers({
    location: destination,
    "content-type": "text/html; charset=utf-8",
    "content-disposition": "inline",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  if (request.method === "HEAD") {
    await reply.send();
    return;
  }
  await reply.send(body);
}

async function serveArtifact(
  request: ArtifactRequest,
  reply: FastifyReply,
  dependencies: ArtifactControllerDependencies,
): Promise<void> {
  const rawArtifactPath = extractRawArtifactPath(request.raw.url);
  if (rawArtifactPath === null) {
    await sendNotFound(reply);
    return;
  }

  const artifact = await dependencies.artifactAccessService.resolve(
    request.params.slug,
    rawArtifactPath,
  );
  if (artifact === null) {
    await sendNotFound(reply);
    return;
  }

  setArtifactHeaders(reply, artifact);
  if (request.method === "HEAD") {
    await reply.send();
    return;
  }
  dependencies.requestObserver.observeArtifactBody(request, reply.raw);
  await reply.send(artifact.openStream());
}

function extractRawArtifactPath(rawUrl: string | undefined): string | null {
  if (rawUrl === undefined) {
    return null;
  }
  const queryStart = rawUrl.indexOf("?");
  const rawPath = queryStart === -1 ? rawUrl : rawUrl.slice(0, queryStart);
  const slugStart = "/s/".length;
  const artifactStart = rawPath.indexOf("/", slugStart);
  if (artifactStart === -1) {
    return null;
  }
  return rawPath.slice(artifactStart + 1);
}

function setArtifactHeaders(reply: FastifyReply, artifact: ReadArtifact): void {
  reply.headers(ARTIFACT_SECURITY_HEADERS);
  reply.header("content-length", artifact.size);
  reply.header("etag", artifact.etag);
  reply.type(artifact.contentType);
}

async function sendNotFound(reply: FastifyReply): Promise<void> {
  await reply.code(404).send();
}
