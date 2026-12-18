# Quiet Mesh, Docker deployment (ADR-0003): one image with the static console, the shared
# BFF handlers on Node.js, and the stdlib Python backend for every Network on the Controller.
# zerotier-one is NOT in this image; the container talks to the host's Controller.

ARG NODE_IMAGE=node:24.21.0-trixie-slim
ARG PYTHON_IMAGE=python:3.12-slim-trixie

FROM ${NODE_IMAGE} AS web
ENV NEXT_TELEMETRY_DISABLED=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /src/web
RUN corepack enable
COPY web/package.json web/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
RUN pnpm build && pnpm build:docker

FROM ${NODE_IMAGE} AS node

FROM ${PYTHON_IMAGE}
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=web /src/web/dist/server.mjs /app/server.mjs
COPY --from=web /src/web/out /app/public
COPY web/migrations /app/migrations
COPY api/src/zt_auth_api.py /app/api/zt_auth_api.py
ENV NODE_ENV=production \
    PYTHONDONTWRITEBYTECODE=1 \
    APP_DIR=/app \
    DATA_DIR=/data
# Runs as root inside the container so it can read the Controller's root-only
# authtoken.secret; compose.yaml drops every capability and forbids privilege escalation.
VOLUME ["/data"]
EXPOSE 8380
ENTRYPOINT ["node", "/app/server.mjs"]
CMD ["serve"]
