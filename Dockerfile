# syntax=docker/dockerfile:1.7

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-bookworm-slim AS builder

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

WORKDIR /build

COPY package.json scripts/activate-pnpm.sh ./

RUN apt-get update \
    && apt-get install --yes --no-install-recommends build-essential python3 \
    && rm -rf /var/lib/apt/lists/* \
    && sh ./activate-pnpm.sh package.json

COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/cli/package.json apps/cli/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/api-client/package.json packages/api-client/package.json
COPY packages/artifact-policy/package.json packages/artifact-policy/package.json
COPY packages/contracts/package.json packages/contracts/package.json

RUN pnpm install --frozen-lockfile \
    && pnpm --filter @static-html-publishing/server rebuild better-sqlite3

COPY apps ./apps
COPY packages ./packages
COPY migrations ./migrations
COPY LICENSE /runtime/LICENSE
COPY tsconfig.base.json tsconfig.scripts.json ./

RUN pnpm --filter @static-html-publishing/server... \
      --filter @static-html-publishing/web... build \
    && pnpm --config.inject-workspace-packages=true \
      --filter @static-html-publishing/server deploy --prod /runtime/apps/server \
    && rm -f /runtime/apps/server/pnpm-lock.yaml \
      /runtime/apps/server/pnpm-workspace.yaml \
      /runtime/apps/server/node_modules/.modules.yaml \
      /runtime/apps/server/node_modules/.package-map.json \
      /runtime/apps/server/node_modules/.pnpm/lock.yaml \
      /runtime/apps/server/node_modules/.pnpm-workspace-state-v1.json \
    && find /runtime/apps/server/dist -type f \
      \( -name '*.d.ts' -o -name '*.d.ts.map' -o -name '*.js.map' \) -delete \
    && find /runtime/apps/server/node_modules -depth -type d \
      \( -name test -o -name tests -o -name __tests__ \) \
      -exec rm -rf -- {} + \
    && mkdir -p /runtime/apps/web /runtime/migrations \
    && cp -R apps/web/dist /runtime/apps/web/dist \
    && cp migrations/*.sql /runtime/migrations/ \
    && cd /runtime/apps/server \
    && node --input-type=module -e \
      "const { default: Database } = await import('better-sqlite3'); const database = new Database(':memory:'); database.prepare('SELECT 1').get(); database.close();"

FROM node:${NODE_VERSION}-bookworm-slim AS runtime

ENV NODE_ENV=production

WORKDIR /opt/openpage

COPY --from=builder --chown=node:node /runtime/ /opt/openpage/

RUN mkdir -p /data/db /data/artifacts /data/tmp /data/trash /data/.mutation \
    && chown -R node:node /data \
    && chmod 0700 /data /data/db /data/artifacts /data/tmp /data/trash /data/.mutation

VOLUME ["/data"]

EXPOSE 3000 3001 9464

HEALTHCHECK --interval=5s --timeout=3s --start-period=20s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health').then((response) => { if (!response.ok) process.exit(1); }).catch(() => process.exit(1));"]

STOPSIGNAL SIGTERM

USER node

CMD ["node", "apps/server/dist/main.js"]
