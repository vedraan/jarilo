# The Jarilo gateway as a container image:
#   docker compose -f docker-compose.yml -f docker-compose.gateway.yml up -d --build
#
# Nothing secret is built in. The bearer token and the model login arrive at
# run time (gateway.env, see gateway.env.example), never as ARG or ENV here.

ARG NODE_IMAGE=node:24-bookworm-slim

# ── build: compile, then keep only what runs ───────────────────────
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ── runtime ────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime

# The model CLI the extractor runs (`claude -p`), at one version on purpose:
# a rebuild must not change what extraction does. Auto-update is off for the same reason.
ARG CLAUDE_CODE_VERSION=2.1.346
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    && npm cache clean --force

# /data holds queue, state, logs and users.json; /data/backups is its own volume.
# Both belong to the unprivileged user, so a fresh named volume is writable.
RUN mkdir -p /data/backups && chown -R node:node /data /home/node

ENV NODE_ENV=production \
    DISABLE_AUTOUPDATER=1 \
    JARILO_CONTAINER=1 \
    JARILO_HOME=/data \
    JARILO_LOG=/data/jarilo.log \
    JARILO_LOG_SOURCE=gateway \
    JARILO_GATEWAY_HOST=0.0.0.0 \
    JARILO_GATEWAY_PORT=8801

WORKDIR /app
COPY --from=build --chown=root:root /app/package.json ./package.json
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY --chown=root:root src/hooks ./src/hooks

USER node
EXPOSE 8801
VOLUME ["/data", "/data/backups"]

# Follows the port and, when the gateway serves HTTPS itself, the scheme (see src/ops/healthcheck.ts).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "dist/ops/healthcheck.js"]

CMD ["node", "dist/mcp/http-server.js"]
