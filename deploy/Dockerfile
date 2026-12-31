# clausroom server image.
# Build from the REPO ROOT (the compose file does this for you):
#   docker build -f deploy/Dockerfile -t clausroom-server .
#
# The container runs ONLY the server (apps/server) and serves the built web UI.
# Bridges run on each human's machine, never in this container.

# ---------- build stage ----------
# The full image has the toolchain better-sqlite3 needs when no prebuilt binary fits.
FROM node:22-bookworm AS build

WORKDIR /app

# Install with the workspace layout in place (manifests first for layer caching).
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY apps/server/package.json apps/server/
COPY apps/bridge/package.json apps/bridge/
COPY apps/web/package.json apps/web/
RUN npm ci

# Build all workspaces (protocol -> server -> bridge -> web).
COPY packages ./packages
COPY apps ./apps
RUN npm run build

# Drop dev dependencies for the runtime copy.
RUN npm prune --omit=dev

# ---------- runtime stage ----------
FROM litestream/litestream:0.5.21 AS litestream
FROM rclone/rclone:1.76.1 AS rclone

FROM node:22-bookworm-slim

# Backup tools (used only when BACKUP_BUCKET is set) and the certificates they need.
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY --from=rclone /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt

# Non-root user; /data volume for DB + artifacts.
RUN useradd --system --uid 10001 --create-home clausroom \
 && mkdir -p /data \
 && chown clausroom:clausroom /data

ENV NODE_ENV=production \
    # 0.0.0.0 INSIDE the container only; compose publishes it on 127.0.0.1.
    AGENT_ROOM_HOST=0.0.0.0 \
    AGENT_ROOM_PORT=3000 \
    AGENT_ROOM_DB=/data/clausroom.sqlite \
    AGENT_ROOM_ARTIFACT_DIR=/data/artifacts \
    AGENT_ROOM_WEB_DIST=/app/apps/web/dist

WORKDIR /app

# Production node_modules (workspace symlinks resolve against the dirs below).
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=build /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=build /app/apps/server/package.json ./apps/server/package.json
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/web/dist ./apps/web/dist

COPY deploy/litestream.yml /etc/litestream.yml
COPY deploy/entrypoint.sh /usr/local/bin/clausroom-entrypoint

# The entrypoint starts as root only to take ownership of /data, then runs
# everything as the clausroom user.
VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.AGENT_ROOM_PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["clausroom-entrypoint"]

CMD ["node", "apps/server/dist/index.js"]
