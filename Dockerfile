# syntax=docker/dockerfile:1
# Agent Swarm MCP Server Dockerfile
# Multi-stage build: compiles to standalone binary for minimal image size

# Stage 1: Build the binary (pinned — keep in sync with Dockerfile.worker's builder)
FROM oven/bun:1.5.0 AS builder

WORKDIR /build

# Copy package files first for better layer caching. The root package.json now declares
# Bun workspaces (apps/{ui,templates-ui,evals}), so their manifests + bunfig.toml (which pins
# linker="hoisted" — Bun defaults workspaces to "isolated", which would hide the root's
# phantom transitive deps and break the compile) must be present for the frozen install
# to resolve the workspace graph. Member deps land in the builder only; the final image
# copies just the compiled binary, so image size is unaffected.
COPY package.json bun.lock* bunfig.toml ./
COPY apps/ui/package.json ./apps/ui/package.json
COPY apps/templates-ui/package.json ./apps/templates-ui/package.json
COPY apps/evals/package.json ./apps/evals/package.json
COPY packages/extensions/package.json ./packages/extensions/package.json
COPY packages/model-catalog/package.json ./packages/model-catalog/package.json
COPY packages/model-routing/package.json ./packages/model-routing/package.json
COPY packages/storage/package.json ./packages/storage/package.json
COPY packages/storage-sqlite/package.json ./packages/storage-sqlite/package.json
COPY packages/storage-postgres/package.json ./packages/storage-postgres/package.json
# Retry with a clean dependency tree: npm answers a burst from one address with 403 for some
# seconds, and an extraction can fail. The wait grows, about 50 s in all.
# Without the packages of apps/*: the binary imports none, and they are 40% of the install.
# The cache is a plain directory, removed at the end: from a cache mount, another file system,
# Bun copies every file instead of linking it (24 s against 17 s on a hosted runner).
RUN export BUN_INSTALL_CACHE_DIR=/tmp/bun-install-cache; \
    for attempt in 1 2 3 4 5; do \
        bun install --frozen-lockfile --filter '!./apps/*' && break; \
        if [ "$attempt" -eq 5 ]; then exit 1; fi; \
        rm -rf node_modules && sleep $((attempt * 5)) || exit 1; \
    done && rm -rf "$BUN_INSTALL_CACHE_DIR"
# Bundles and staged files built from node_modules alone sit above the source
# COPYs, so a src/ edit does not rebuild them. tsconfig.json is copied first
# because bun build reads it.
COPY tsconfig.json ./
RUN mkdir -p scripts-runtime && \
    bun build ./node_modules/just-bash/dist/bundle/index.js \
      --target bun --no-splitting \
      --outfile ./scripts-runtime/node_modules/just-bash/index.js && \
    echo '{"type":"module","main":"index.js"}' > ./scripts-runtime/node_modules/just-bash/package.json && \
    bun build ./node_modules/@desplega.ai/agent-fs-just-bash/dist/index.js \
      --target bun --no-splitting \
      --outfile ./scripts-runtime/node_modules/@desplega.ai/agent-fs-just-bash/index.js && \
    echo '{"type":"module","main":"index.js"}' > ./scripts-runtime/node_modules/@desplega.ai/agent-fs-just-bash/package.json && \
    bun build ./node_modules/zod/index.js \
      --target bun --no-splitting \
      --outfile ./scripts-runtime/zod.bundle.js

# Stage zod's ESM sources (~1 MB of .js) for the opt-in quickjs script
# executor (SCRIPT_EXECUTOR=quickjs). It bundles each script with Bun.build,
# and only the real ESM sources tree-shake: a script that uses z.object and
# z.string().email() bundles to ~87 KB, but ~340 KB against zod.bundle.js.
RUN mkdir -p scripts-runtime/zod-esm && cd node_modules/zod && \
    find . -name '*.js' -print0 | tar --null -cf - -T - | tar -xf - -C /build/scripts-runtime/zod-esm

# Copy TypeScript lib .d.ts files for script typecheck in compiled binary mode.
# The compiled binary embeds .js modules in /$bunfs/ but not .d.ts files, so
# the TypeScript compiler can't load the default lib (Error, Number, etc.) without
# these real-filesystem copies.
RUN mkdir -p typescript-lib && cp node_modules/typescript/lib/lib.*.d.ts typescript-lib/

# Stage the `zod` declaration files for script typecheck in compiled-binary mode.
# `zod` is on the script import allowlist, but the compiled binary doesn't ship
# node_modules — so the TypeScript compiler can't resolve `import { z } from "zod"`
# without a real on-disk copy. Copy only the declaration files (mirrors the
# typescript-lib step above) to keep the runtime image slim.
RUN mkdir -p script-types/node_modules && cd node_modules && \
    find zod \( -name '*.d.ts' -o -name '*.d.cts' -o -name 'package.json' \) -print0 \
      | tar --null -cf - -T - \
      | tar -xf - -C /build/script-types/node_modules

COPY packages/extensions/ ./packages/extensions/
COPY packages/model-catalog/ ./packages/model-catalog/
COPY packages/model-routing/ ./packages/model-routing/
COPY packages/storage/ ./packages/storage/
COPY packages/storage-sqlite/ ./packages/storage-sqlite/
COPY packages/storage-postgres/ ./packages/storage-postgres/

# Copy source files
COPY src/ ./src/
COPY templates/ ./templates/
# Bundled into the binary by src/slack/manifest.ts (onboarding Slack step).
COPY slack-manifest.json ./

# Pre-bundle script runtime files into self-contained JS bundles.
# The compiled API binary cannot share its /$bunfs/ virtual filesystem with
# spawned subprocesses — bun run /$bunfs/eval-harness.ts fails in the harness
# subprocess. Pre-building to real .js files on disk fixes this.
#
# just-bash (ctx.fs / ctx.sh) stays out of the harness bundle: inlined, it
# grows the bundle from ~250 KB to ~4.5 MB and every native run parses it.
# It gets its own bundles under scripts-runtime/node_modules (built above), which
# the harness resolves only on the first ctx.fs / ctx.sh call.
RUN mkdir -p scripts-runtime script-workflows-runtime && \
    bun build ./src/scripts-runtime/eval-harness.ts \
      --target bun --no-splitting \
      --external just-bash --external @desplega.ai/agent-fs-just-bash \
      --outfile ./scripts-runtime/eval-harness.bundle.js && \
    bun build ./src/scripts-runtime/extract-args-schema.ts \
      --target bun --no-splitting \
      --outfile ./scripts-runtime/extract-args-schema.bundle.js && \
    bun build ./src/script-workflows/harness.ts \
      --target bun --no-splitting \
      --outfile ./script-workflows-runtime/harness.bundle.js && \
    bun build ./src/scripts-runtime/stdlib/index.ts \
      --target bun --no-splitting \
      --outfile ./scripts-runtime/stdlib.bundle.js && \
    bun build ./src/scripts-runtime/swarm-sdk.ts \
      --target bun --no-splitting \
      --outfile ./scripts-runtime/swarm-sdk.bundle.js && \
    bun build ./src/scripts-runtime/zod-mini-bundle.ts \
      --target bun --no-splitting \
      --outfile ./scripts-runtime/zod-mini.bundle.js && \
    bun build ./src/extensions/contract-runtime.ts \
      --target bun --no-splitting \
      --outfile ./scripts-runtime/extensions-contract.bundle.js

# Compile the API to a standalone binary. src/api-entry.ts boots the HTTP server
# (src/http.ts), or runs `db-copy` without the API when the first argument is `db-copy`.
# The quickjs executor, sheet engine and script typecheck workers are separate entrypoints inside the binary.
# (The SQLite memory search read worker starts from a Blob URL and needs none.)
RUN bun build ./src/api-entry.ts ./src/scripts-runtime/executors/quickjs-worker.ts \
      ./src/be/primitives/sheets/engine-worker.ts ./src/be/scripts/typecheck-worker.ts \
      --compile --compile-exec-argv='--expose-gc' --outfile ./agent-swarm-api

# Stage 2: Minimal runtime image
FROM debian:bookworm-slim
ARG TARGETARCH

# Install minimal dependencies (for bun:sqlite and networking).
# python3 is required by the script-workflow executor's `python` runtime.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    wget \
    curl \
    jq \
    python3 \
    fuse3 libfuse2 \
    && rm -rf /var/lib/apt/lists/*

# Google Antigravity CLI (`agy`) enables interactive Google OAuth sign-in from
# Connect > AI providers (`POST /api/antigravity-oauth/auth`) on stock API
# deployments without embedding any Google OAuth client secret in source code.
# Keep AGY_VERSION, AGY_BUILD, both SHA-512 pins, Dockerfile.worker, and
# AGY_PINNED_VERSION in src/providers/antigravity-adapter.ts in sync.
ARG AGY_VERSION=1.6.4
ARG AGY_BUILD=4620199824064512
ARG AGY_SHA512_AMD64=ec5844c3130cd78b9ccdb10ec9bf6f6ec960933b4cc3efe7c23c6a80b4635591d2a4b3cc9d8e25c5afe0b60adddca3452cbea67112bade42f09240ad5e1d3272
ARG AGY_SHA512_ARM64=4ccca64dd7eb8aafcc0513350f4d7f3b46c71c2a71751eca329a0c492b4c59fe627d9e741786dcba0fb02c70143747392eb1380573ce0629690868afee409265
RUN case "$TARGETARCH" in \
      amd64) agy_dir=linux-x64; agy_file=cli_linux_x64.tar.gz; agy_sha512="$AGY_SHA512_AMD64" ;; \
      arm64) agy_dir=linux-arm; agy_file=cli_linux_arm64.tar.gz; agy_sha512="$AGY_SHA512_ARM64" ;; \
      *) echo "Unsupported agy architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && mkdir -p /tmp/agy-stage \
    && curl -fsSL "https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_VERSION}-${AGY_BUILD}/${agy_dir}/${agy_file}" -o /tmp/agy-stage/agy.tgz \
    && echo "${agy_sha512}  /tmp/agy-stage/agy.tgz" | sha512sum -c - \
    && tar -xzf /tmp/agy-stage/agy.tgz --no-same-owner -C /tmp/agy-stage \
    && agy_bin=$(find /tmp/agy-stage -maxdepth 2 -type f \( -name antigravity -o -name agy \) | head -n 1) \
    && test -n "$agy_bin" \
    && install -m 0755 "$agy_bin" /usr/local/bin/agy \
    && HOME=/tmp/agy-home AGY_CLI_DISABLE_AUTO_UPDATE=1 /usr/local/bin/agy --version | grep -qx "${AGY_VERSION}" \
    && rm -rf /tmp/agy-stage /tmp/agy-home

# Copy the bun CLI from the builder image so the script-workflow executor's
# `ts` runtime (`bun -e <script>`) works at runtime. The compiled API binary
# does not include the bun CLI itself.
COPY --from=builder /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /app

# Layers below run from least to most often changed: the compiled binary and
# the script bundles change on every src/ edit, so they come last.

# Create data directory for SQLite (WAL mode needs .sqlite, .sqlite-wal, .sqlite-shm on same filesystem)
RUN mkdir -p /app/data /workspace/shared

COPY --chmod=755 api-entrypoint.sh /api-entrypoint.sh

# Curated OpenAPI snapshots are loaded by vendored script connections at runtime.
COPY vendored-openapi/ /app/vendored-openapi/

# Copy vendored models.dev pricing snapshot so the compiled binary can seed
# pricing rows from a real filesystem path at runtime.
COPY src/be/modelsdev-cache.json /app/src/be/modelsdev-cache.json

# Copy sqlite-vec native extension on real disk. `bun build --compile` embeds JS
# into /$bunfs/ but not native .so files, and dlopen can't load from /$bunfs/.
# The glob matches whichever arch-specific sqlite-vec optional dep bun installed
# for this build (sqlite-vec-linux-x64 or sqlite-vec-linux-arm64).
COPY --from=builder /build/node_modules/sqlite-vec-linux-*/vec0.so /app/extensions/vec0.so

# Copy TypeScript lib .d.ts files for script typecheck in compiled binary mode.
COPY --from=builder /build/typescript-lib/ /app/typescript-lib/

# Copy staged `zod` declaration files for script typecheck in compiled binary
# mode. `zod` is on the script import allowlist; the compiled binary doesn't
# ship node_modules, so the TypeScript compiler resolves it from here instead.
COPY --from=builder /build/script-types/ /app/script-types/

# Copy package.json for version info
COPY package.json ./

# Copy migration SQL files (compiled binary can't read from /$bunfs virtual filesystem)
COPY src/be/migrations/*.sql /app/migrations/
# The Postgres chain (SQL, parts and the JSON metadata) is resolved as
# $MIGRATIONS_DIR/postgres by src/be/storage-root.ts.
COPY src/be/migrations/postgres/ /app/migrations/postgres/

# Copy script runtime bundles — needed by the harness subprocess.
# The compiled binary can't share its /$bunfs/ virtual filesystem with spawned
# bun processes, so these are pre-built real-filesystem .js files.
COPY --from=builder /build/scripts-runtime/ /app/scripts-runtime/

# Copy script workflow runtime bundle — needed by durable script-run subprocesses.
COPY --from=builder /build/script-workflows-runtime/ /app/script-workflows-runtime/

# Copy compiled binary from builder.
# --chmod avoids a separate `RUN chmod` layer that would duplicate the binary.
COPY --from=builder --chmod=755 /build/agent-swarm-api /usr/local/bin/agent-swarm-api
# The binary embeds the Space Mono font for chat card images; its OFL asks that
# the copyright and license ship with it.
COPY src/integrations/chat-sdk/fonts/spacemono-OFL.txt /usr/share/doc/agent-swarm/space-mono-OFL.txt

ENV PORT=3013
ENV DATABASE_PATH=/app/data/agent-swarm-db.sqlite
ENV MIGRATIONS_DIR=/app/migrations
ENV SQLITE_VEC_EXTENSION_PATH=/app/extensions/vec0.so
ENV SCRIPT_RUNTIME_DIR=/app/scripts-runtime
ENV SCRIPT_WORKFLOW_RUNTIME_DIR=/app/script-workflows-runtime
ENV TS_LIB_DIR=/app/typescript-lib
ENV SCRIPT_TYPES_DIR=/app/script-types

VOLUME /app/data

EXPOSE 3013

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://localhost:3013/health || exit 1

ENTRYPOINT ["/api-entrypoint.sh"]
