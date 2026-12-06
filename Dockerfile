# syntax=docker/dockerfile:1
#
# The Node Host as a container image: `yota serve`, configured by environment variables (see
# docs/configuration.md). By default it serves from the local-disk Store in the /data volume.
#
#   docker build -t yota .
#   docker run -p 3000:3000 -v yota-data:/data -e YOTA_APPS=my-app yota

# Build: install only what the CLI needs and bundle it into one file. The bundle is plain
# JavaScript, so this stage runs on the build machine's own platform for every target.
FROM --platform=$BUILDPLATFORM node:24-slim AS build
WORKDIR /src
RUN corepack enable pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile --filter "@yotajs/cli..."
RUN pnpm --filter @yotajs/cli bundle

# Run: Node and the bundle, as the unprivileged `node` user.
FROM node:24-slim
ENV NODE_ENV=production \
    YOTA_PORT=3000 \
    YOTA_STORE=fs \
    YOTA_STORE_ROOT=/data
RUN mkdir /data && chown node:node /data
COPY --from=build /src/packages/cli/build/yota.mjs /app/yota.mjs
COPY docker/healthcheck.mjs /app/healthcheck.mjs
USER node
WORKDIR /app
# Updates and Release states for the local-disk Store. Mount a volume or a host directory here.
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "/app/healthcheck.mjs"]
ENTRYPOINT ["node", "/app/yota.mjs"]
CMD ["serve"]
