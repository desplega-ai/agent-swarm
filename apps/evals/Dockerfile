# syntax=docker/dockerfile:1
FROM oven/bun:1.5.0

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*

ENV EVALS_PORT=4801 \
    BUN_INSTALL_CACHE_DIR=/tmp/bun-cache

# Build with the repo root as context:
#   docker build -f apps/evals/Dockerfile .
#
# The eval runner imports root src/e2b helpers, the codex ChatGPT OAuth helpers
# (src/swarm/codex-auth.ts), the models.dev pricing snapshot and the
# @desplega/extensions bundle-path guard, so the image needs those repo-root
# files and packages/extensions/ in addition to evals/.
#
# evals is a member of the root Bun workspace: its deps are recorded ONLY in the
# root bun.lock (there is no evals/bun.lock anymore). Install at the workspace
# root with every member manifest present, same preamble as the root Dockerfiles;
# the hoisted linker (bunfig.toml) puts node_modules at /app, where /app/evals
# resolves it up the tree — no symlink shim needed.
COPY package.json bun.lock bunfig.toml ./
COPY apps/ui/package.json ./apps/ui/
COPY apps/templates-ui/package.json ./apps/templates-ui/
COPY apps/evals/package.json ./apps/evals/
COPY packages/extensions/package.json ./packages/extensions/
COPY packages/model-catalog/package.json ./packages/model-catalog/
COPY packages/model-routing/package.json ./packages/model-routing/
COPY packages/storage/package.json ./packages/storage/
COPY packages/storage-sqlite/package.json ./packages/storage-sqlite/
COPY packages/storage-postgres/package.json ./packages/storage-postgres/
# Retry transient extraction failures with a clean dependency tree.
# The cache mount keeps downloaded packages across local rebuilds and never lands in a layer.
RUN --mount=type=cache,id=bun-install-cache,target=/tmp/bun-cache,sharing=locked \
    for attempt in 1 2 3; do \
        bun install --frozen-lockfile && break; \
        if [ "$attempt" -eq 3 ]; then exit 1; fi; \
        rm -rf node_modules && sleep 2 || exit 1; \
    done
COPY packages/model-catalog ./packages/model-catalog
COPY packages/model-routing ./packages/model-routing

# The dashboard bundle reads only apps/evals/ui, so build it before the rest of the
# sources: an edit to the runner, scenarios or root src/ keeps this layer cached.
COPY apps/evals/ui ./apps/evals/ui
WORKDIR /app/apps/evals
RUN bun run ui:build

COPY apps/evals /app/apps/evals
COPY src/e2b /app/src/e2b
COPY src/utils /app/src/utils
COPY src/providers/codex-oauth /app/src/providers/codex-oauth
COPY packages/extensions /app/packages/extensions
COPY src/be/modelsdev-cache.json /app/src/be/modelsdev-cache.json

# The deployed service mounts a volume at /data, so a redeploy reuses the replica.
ENV NODE_ENV=production \
    EVALS_DB_REPLICA_PATH=/data/evals-replica.db

EXPOSE 4801
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "const port = process.env.EVALS_PORT || '4801'; const res = await fetch('http://127.0.0.1:' + port + '/health'); if (!res.ok) process.exit(1)"

CMD ["bun", "src/cli.ts", "serve"]
