# Deployment Guide

This guide covers all deployment options for Agent Swarm.

## Table of Contents

- [Kubernetes and Helm](https://docs.agent-swarm.dev/docs/guides/kubernetes) — API ingress, dashboard access, and CORS diagnostics
- [Docker Compose (Recommended)](#docker-compose-recommended)
- [agent-env full stack](./deploy/agent-env/README.md) — API, dashboard, 2 Claude workers and agent-fs in one `agent-env up`, optionally behind a public preview
- [Postgres storage engine (optional)](#postgres-storage-engine-optional)
- [Docker Worker](#docker-worker)
- [Server Deployment (systemd)](#server-deployment-systemd)
- [Graceful Shutdown & Task Resume](#graceful-shutdown--task-resume)
- [Environment Variables](#environment-variables)
- [Slack Integration](#slack-integration)
- [GitHub App Integration](#github-app-integration)
- [Sentry Integration](#sentry-integration)
- [System Prompts](#system-prompts)
- [Publishing (Maintainers)](#publishing-maintainers)
- [Self-Hosted SSO](#self-hosted-sso)

---

## Self-Hosted SSO

Protect your deployment with Single Sign-On. Three compatible deployment modes are documented in [`docs-site/content/docs/(documentation)/guides/self-hosted-sso.mdx`](./docs-site/content/docs/(documentation)/guides/self-hosted-sso.mdx) and the [Self-Hosted SSO guide](https://agent-swarm.dev/docs/guides/self-hosted-sso) on the docs site:

1. **oauth2-proxy quickstart** — zero-code reverse-proxy gate. Example configs in [`examples/sso/`](./examples/sso/).
2. **Native OIDC middleware** — proposed automatic OIDC-to-user token exchange (not yet implemented). Per-user `aswt_` tokens can already be minted from the People page or Users API.
3. **Trusted-header mode** (recommended) — oauth2-proxy handles the IdP dance; the app trusts forwarded identity headers for per-user attribution.

---

## Docker Compose (Recommended)

The easiest way to deploy a full swarm with API, workers, and lead agent.

### Prerequisites

- Docker & Docker Compose installed (rootless Podman with a Compose provider also works; see [Rootless Podman](https://docs.agent-swarm.dev/docs/guides/podman-rootless))
- One supported harness credential from the table below
- An API key that all services share. Generate it with `openssl rand -hex 32`

### Quick Start

**Step 1:** Copy the example compose file. [`docker-compose.example.yml`](https://github.com/desplega-ai/agent-swarm/blob/main/docker-compose.example.yml) is the reference deployment. Deploy every agent in it by default (1 lead and 11 workers, see [What's Included](#whats-included)), and remove agents only when you have a reason to.

```bash
cp docker-compose.example.yml docker-compose.yml
```

**Step 2:** Create your `.env` file with the required variables.

```bash
# ---- Required ----
# Swarm API key, shared by the API and every agent. Generate it: openssl rand -hex 32
API_KEY=
HARNESS_PROVIDER=claude
CLAUDE_CODE_OAUTH_TOKEN=your-oauth-token   # Or configure another provider below
AGENT_SWARM_VERSION=1.150.0                # Pin a release. Blank tracks `:latest` — see Step 4
MINIO_ROOT_USER=agentfs                    # MinIO login, also agent-fs's storage key
MINIO_ROOT_PASSWORD=                       # Run `openssl rand -hex 24` and paste here

# ---- Optional ----
GITHUB_TOKEN=your-github-token             # For git operations inside agents
GITHUB_EMAIL=you@example.com
GITHUB_NAME=Your Name
SWARM_URL=localhost                         # Base domain for service discovery
```

Choose one provider for the whole example fleet:

| Provider | `HARNESS_PROVIDER` | Credential/configuration |
| --- | --- | --- |
| Claude Code | `claude` | `CLAUDE_CODE_OAUTH_TOKEN` (run `claude setup-token`) or `ANTHROPIC_API_KEY` |
| OpenAI | `codex` | `OPENAI_API_KEY` |
| OpenRouter | `pi` | `OPENROUTER_API_KEY` and a `MODEL_OVERRIDE` such as `openrouter/anthropic/claude-sonnet-4-5` |
| AWS Bedrock (alpha) | `pi` | `AWS_REGION`, `MODEL_OVERRIDE=amazon-bedrock/<model-id>`, and AWS access keys or `AWS_PROFILE` |

Alpha: session summaries, memory rating, spend tracking and model tiers may be missing on Bedrock. See [model providers and gateways](https://docs.agent-swarm.dev/docs/guides/provider-auth/model-gateways) and [what each provider supports](https://docs.agent-swarm.dev/docs/guides/harness-configuration#supported-harnesses).

> **Tip:** Claude users can pass multiple OAuth tokens for load balancing: `CLAUDE_CODE_OAUTH_TOKEN=token1,token2,token3`.

**Step 3:** Optionally set agent ID overrides in `.env`.

Leave the Docker Compose agent ID variables blank to generate a UUID on first boot and reuse it across restarts. Each service stores its ID in `/workspace/personal/.agent-id` on its own volume.

To retain an existing identity, set the service's override in `.env` (for example, `LEAD_AGENT_ID` or `WORKER_1_AGENT_ID`). An explicit override takes precedence over the saved ID and is persisted to the same file. See `.env.docker.example` for all override variables.

Removing personal volumes also removes generated IDs.

**Step 4:** Pin the image version.

`AGENT_SWARM_VERSION` in `.env` drives the tag for the API and every agent service. Leaving it blank resolves to `:latest`, which is rebuilt and moved on **every commit to `main`** — it is not a release. A version tag is published only when the release version changes. Because the example sets `pull_policy: always`, an unpinned deployment can move to a newer build on any `up -d` or container restart, which lets the API and the agents drift onto different code.

Pin a version from [releases](https://github.com/desplega-ai/agent-swarm/releases) and confirm every service resolved the same tag:

```bash
docker compose config | grep -E 'image: .*(agent-swarm|agent-swarm-worker):'
```

Changing this value later is an upgrade, not a restart. Migrations are forward-only, so re-pinning to an older tag does **not** roll back a schema change — only a database backup taken before the upgrade does. Back it up (see [Volumes & Persistence](#volumes--persistence)), then:

```bash
docker compose pull      # explicit: a moved tag is not re-pulled unless pull_policy is always
docker compose up -d
docker compose images    # confirm what is actually running
```

Verify with `/health` **and** a completed task, not `/health` alone. On Kubernetes the chart pins images through its `appVersion`; pass `--version` to `helm upgrade` or it moves to the newest published chart.

**Step 5:** Start the swarm.

```bash
docker compose up -d
```

**Step 6:** Verify everything is running.

```bash
# Check all services are up
docker compose ps

# Check API health
curl http://localhost:3013/health

# List registered agents
curl -s -H "Authorization: Bearer YOUR_API_KEY" http://localhost:3013/api/agents | jq '.agents[] | {name, status, isLead}'
```

### ARM Compatibility (Apple Silicon)

All services in the docker-compose files include `platform: linux/amd64` to avoid `no matching manifest for linux/arm64/v8` errors on Apple Silicon Macs. The Docker images are built for `linux/amd64` and run via Rosetta emulation.

### What's Included

The example `docker-compose.yml` sets up:

- **API service** (port 3013) — MCP HTTP server with SQLite database (or Postgres, see [Postgres storage engine](#postgres-storage-engine-optional))
- **12 agent services: 1 lead and 11 workers covering all 11 official templates**, each bootstrapped via `TEMPLATE_ID`:
  - **1 lead** — Coordinator that delegates tasks to workers
  - **2 coders** — Worker replicas that execute coding tasks
  - **9 specialized workers** — `content-writer`, `content-reviewer`, `content-strategist`, `researcher`, `reviewer`, `tester`, `forward-deployed-engineer`, `ux-principles`, and `discoverability-optimizer`

### Volumes & Persistence

The swarm uses Docker named volumes to persist data across restarts and upgrades.

```
Docker Volume            → Container Path        → What It Stores
─────────────────────────────────────────────────────────────────────
swarm_api_data           → /app/data             → SQLite DB (agent-swarm-db.sqlite)
swarm_logs               → /logs                 → Session logs (all agents share this)
swarm_shared             → /workspace/shared     → Shared workspace (all agents read/write)
swarm_lead               → /workspace/personal   → Lead agent's private workspace
swarm_worker_1           → /workspace/personal   → Worker 1's private workspace
swarm_worker_2           → /workspace/personal   → Worker 2's private workspace
swarm_content_writer     → /workspace/personal   → Content writer's private workspace
swarm_content_reviewer   → /workspace/personal   → Content reviewer's private workspace
swarm_content_strategist → /workspace/personal   → Content strategist's private workspace
```

**How it works:**

- **`swarm_api_data`** — The most critical volume. Contains the SQLite database with all tasks, agents, schedules, and configuration, plus auto-generated secrets such as `.page-session-secret`. **Back this up regularly.** Losing this volume means losing swarm state and invalidates existing authenticated page sessions.

#### Migrating from the `/app` mount

Installs created before this change mount `swarm_api` at `/app` instead of `swarm_api_data` at `/app/data`. **Fix this — it silently breaks upgrades.**

A Docker named volume copies image content only on *first* population, then shadows that path forever. Mounting `/app` therefore freezes everything the image ships there — `migrations/`, `package.json`, `extensions/`, `scripts-runtime/`, `script-types/`, `typescript-lib/`, `vendored-openapi/` — at install time. The compiled binary lives outside `/app` (`/usr/local/bin/agent-swarm-api`), so **the code upgrades while its migrations do not**. The API then queries columns and tables that no migration in its frozen directory ever created, and every affected write fails with `SQLiteError: table … has no column named …`.

It is undetectable from the outside: `/health` reads the stale `/app/package.json`, so it reports the *old* version and stays green while newer code runs.

Detect it by comparing the running container against its own image:

```bash
docker compose exec api sh -c 'ls /app/migrations | wc -l; grep \"version\" /app/package.json'
docker run --rm --entrypoint sh ghcr.io/desplega-ai/agent-swarm:<your tag> \
  -c 'ls /app/migrations | wc -l; grep \"version\" /app/package.json'
```

Differing counts or versions confirm the shadowing. Migrate with a one-time copy — only `/app/data` needs to persist:

```bash
docker compose down
docker run --rm -v swarm_api:/old -v swarm_api_data:/new alpine \
  sh -c 'cp -a /old/data/. /new/ && ls -la /new'   # expect agent-swarm-db.sqlite
docker compose up -d
```

Keep the old `swarm_api` volume until the upgraded install is verified, then delete it. Worker volumes are unaffected — they mount `/workspace/*` and `/logs`, which is intended agent state.
- **`swarm_logs`** — Shared by all agent containers. Each agent writes session logs here. Useful for debugging but not critical — can be recreated.
- **`swarm_shared`** — A workspace visible to all agents. Each agent creates subdirectories under `/workspace/shared/{thoughts,memory,downloads,misc}/$AGENT_ID`. Agents can read each other's files but conventionally only write to their own subdirectory.
- **`swarm_<agent>`** (personal volumes) — Each agent gets an isolated workspace at `/workspace/personal` for its own files. Not visible to other agents.

**Backup:**

```bash
# Back up the API database, its WAL sidecars, and the persisted page-session secret
docker run --rm -v swarm_api_data:/data -v $(pwd):/backup alpine \
  sh -c 'cp -a /data/. /backup/swarm-api-data-backup/'
```

> **Note:** The API volume is `swarm_api_data`, mounted at `/app/data`. Installs created before that change mount `swarm_api` at `/app` — substitute that name and use `-v swarm_api:/old` with `cp -a /old/data/.`. See [Migrating from the `/app` mount](#migrating-from-the-app-mount).

### Postgres storage engine (optional)

The API runs on SQLite by default. Set `DATABASE_URL` to a `postgres://` URL to run it on Postgres (16 or later, 18 recommended) with pgvector instead. Nothing changes for an install that does not set it.

```bash
# .env
POSTGRES_PASSWORD=<strong password>
docker compose -f docker-compose.example.yml -f docker-compose.postgres.yml --env-file .env up -d
```

- One API process per database on both engines. A second API on the same Postgres database stops with a clear error.
- Keep the `swarm_api_data` volume: it holds the encryption key file and the page-session secret.
- `db-query` needs a restricted reader role and `DATABASE_QUERY_URL`; without it the tool is off on Postgres.
- Back up Postgres with your provider or `pg_dump`. Litestream is for SQLite only.
- Move an existing SQLite database with `agent-swarm db-copy --from <file> --to <url>`.

Setup, the reader role, the cutover procedure and the limits: [runbooks/postgres.md](./runbooks/postgres.md). Helm: `database.url` or `database.existingSecret` ([Kubernetes guide](https://docs.agent-swarm.dev/docs/guides/kubernetes)).

### Database retention

**New installs start with retention on.** On the boot that creates the database, the server stores `SESSION_LOG_RETENTION_DAYS=30`, `SCRIPT_RUNS_RETENTION_DAYS=30`, `EVENTS_RETENTION_DAYS=90`, `AGENT_LOG_RETENTION_DAYS=90`, `WORKFLOW_RUNS_RETENTION_DAYS=30`, `SESSION_TOKENS_RETENTION_DAYS=7`, `OBJECT_EVENTS_RETENTION_DAYS=90` and `CONTEXT_VERSIONS_KEEP_LATEST=100` as global config rows, and rows past those limits are permanently deleted. Delete a key in Settings → Configuration to turn its sweep off; the server never stores it again. To start without a default, set the key in the environment before the first boot: `0` keeps the sweep off, and a valid value applies as is. An install that already exists is not changed on upgrade, and the next paragraph describes it.

`SESSION_LOG_RETENTION_DAYS`, `AGENT_LOG_RETENTION_DAYS`, `EVENTS_RETENTION_DAYS`, `SCRIPT_RUNS_RETENTION_DAYS`, `WORKFLOW_RUNS_RETENTION_DAYS`, `SESSION_TOKENS_RETENTION_DAYS`, `OBJECT_EVENTS_RETENTION_DAYS`, and `CONTEXT_VERSIONS_KEEP_LATEST` are disabled until you set them. Each `*_RETENTION_DAYS` value permanently deletes rows older than its window. `CONTEXT_VERSIONS_KEEP_LATEST` is a count, not a window: it keeps that many newest `context_versions` rows per agent and field and deletes older profile history, never the newest version. `SCRIPT_RUNS_RETENTION_DAYS` deletes only finished script runs and their journal, never a running or paused run or a run with an idempotency key. `WORKFLOW_RUNS_RETENTION_DAYS` measures terminal run age from completion, keeps trees with live or recent descendants, and removes steps and unreferenced snapshots with expired runs. Tasks and accepted trigger deduplication survive; old run links return 404. Its dry-run count is the currently deletable tree frontier, which grows as parents are removed. `SESSION_TOKENS_RETENTION_DAYS` deletes session tokens revoked or expired more than that many days ago; auth already rejects them. Start with `DB_RETENTION_DRY_RUN=true`, confirm the exact would-delete count through the `agentswarm.db.retention.backlog` metric and `GET /api/metrics`, then enable one table at a time.

The sweep reads three tuning values on every tick: `DB_RETENTION_TICK_BUDGET_MS` (default `30000`, range `1000`–`300000`), `DB_RETENTION_CATCHUP_INTERVAL_MS` (default `60000`, range `5000`–`3600000`), and `DB_RETENTION_MAX_STATEMENT_MS` (default `250`, range `25`–`5000`). See [runbooks/db-retention.md](./runbooks/db-retention.md) before activation.

### Adding More Workers

To add a worker, copy an existing worker block in `docker-compose.yml`:

1. Give it a new service name (e.g., `worker-3`)
2. Generate a new `AGENT_ID` UUID
3. Add a new personal volume (e.g., `swarm_worker_3:/workspace/personal`)
4. Declare the volume at the bottom of the file
5. Pick a new host port (e.g., `3023:3000`)

### Graceful Shutdown

The docker-compose example uses `stop_grace_period: 60s` to allow graceful task pause during deployments. When a container receives SIGTERM:

1. In-progress tasks are **paused** (not failed)
2. Task state and progress are preserved
3. After restart, paused tasks are automatically **resumed** with context

This enables zero-downtime deployments. See [Graceful Shutdown & Task Resume](#graceful-shutdown--task-resume) for details.

> **Important:** Use stable `AGENT_ID` values for each worker to enable task resume after restarts.

---

## Docker Worker

Run individual Claude workers in containers.

### Pull from Registry

```bash
# Pin a release. `:latest` is rebuilt on every commit to `main` and is not a release.
docker pull ghcr.io/desplega-ai/agent-swarm-worker:1.150.0

# Slim variant for CI/E2E (all four harnesses, no playwright/postgres/redis/glab
# or dev toolchain — see docs-site "Published Artifacts" for the full matrix)
docker pull ghcr.io/desplega-ai/agent-swarm-worker:slim
```

### Build Locally

```bash
# Build the worker image (full)
docker build -f Dockerfile.worker -t agent-swarm-worker .

# Or using npm script
bun run docker:build:worker

# Slim variant (CI/E2E)
bun run docker:build:worker:slim

# Override the pinned Claude Code version (default: 2.1.358)
docker build -f Dockerfile.worker --build-arg CLAUDE_CODE_VERSION=2.2.0 -t agent-swarm-worker .
```

Current worker-image defaults in `Dockerfile.worker`:

- `CLAUDE_CODE_VERSION=2.1.358`
- `PI_CODING_AGENT_VERSION=1.12.0`
- `CODEX_VERSION=0.180.0`
- `OPENCODE_VERSION=2.7.0` (installs `@opencode/cli` and `@opencode/sdk`)

The image also sets `DISABLE_AUTOUPDATER=1` so Claude Code stays on the pinned version instead of self-updating at runtime.

The worker image now also ships PostgreSQL 18 server binaries (`initdb`, `pg_ctl`, `psql`, `pg_stat_statements`) for local backend or integration-style test setups. They stay dormant unless you opt in with `SWARM_DEP_POSTGRES_ENABLED=true`, which runs [`scripts/init-local-postgres.sh`](./scripts/init-local-postgres.sh) from the entrypoint. The helper defaults to `localhost:5433` and can be tuned with `LOCAL_POSTGRES_DATA_DIR`, `LOCAL_POSTGRES_PORT`, `LOCAL_POSTGRES_USER`, `LOCAL_POSTGRES_PASSWORD`, and `LOCAL_POSTGRES_DB`.

Set a non-empty `LOCAL_POSTGRES_PASSWORD` in the worker environment before enabling PostgreSQL. The helper has no password default and reapplies the supplied value to existing clusters on every invocation. Configure password-using clients with that value; loopback binding and local trust authentication are unchanged.

The worker image also now bundles the Ubuntu runtime libraries Playwright's Chromium binary needs at launch time, so `agent-browser` / browser-automation tasks no longer need an extra per-agent `apt` bootstrap just to start the bundled browser.

Both `Dockerfile` and `Dockerfile.worker` now copy the repository `templates/` directory into the image, so system-default skills and templates are available inside compiled deployments without an extra post-build sync step.

Workers also ship a best-effort `install-repo-hooks.sh` helper at `/usr/local/bin/install-repo-hooks.sh`. When a repo is registered with `hooks: { enabled: true }`, the runner invokes that helper after cloning or refreshing the repo so repository-local git hooks can be bootstrapped automatically inside the worker checkout. For Husky, the helper runs `npm install --ignore-scripts`, then the repo's local `husky` for version 9 and later or `husky install` for earlier versions. Only the lead, the operator key or a dashboard user holding the admin-only `repo.exec-config.write` verb may change a repo's `url`, `clonePath` or `hooks`.

The entrypoint also sets a system `init.templateDir` whose `pre-push` shim reaches clones outside the registered clone path (for example a `mktemp -d` checkout). The shim runs prek only when prek is installed, the checkout has a `prek.toml` or `.pre-commit-config.yaml`, and `origin` is an auto-cloned repo registered with hooks enabled. Otherwise it exits 0. `install-repo-hooks.sh` replaces the shim with prek's own hook.

### Run

```bash
# Using pre-built image
docker run --rm -it \
  -e CLAUDE_CODE_OAUTH_TOKEN=your-token \
  -e API_KEY=your-api-key \
  -v ./logs:/logs \
  -v ./work:/workspace \
  ghcr.io/desplega-ai/agent-swarm-worker

# With custom system prompt
docker run --rm -it \
  -e CLAUDE_CODE_OAUTH_TOKEN=your-token \
  -e API_KEY=your-api-key \
  -e SYSTEM_PROMPT="You are a Python specialist" \
  -v ./logs:/logs \
  -v ./work:/workspace \
  ghcr.io/desplega-ai/agent-swarm-worker

# With system prompt from file
docker run --rm -it \
  -e CLAUDE_CODE_OAUTH_TOKEN=your-token \
  -e API_KEY=your-api-key \
  -e SYSTEM_PROMPT_FILE=/workspace/prompts/specialist.txt \
  -v ./work:/workspace \
  ghcr.io/desplega-ai/agent-swarm-worker

# Using npm script (requires .env.docker file)
bun run docker:run:worker
```

### Troubleshooting

**Permission denied when writing to /workspace**

```bash
# Option 1: Fix permissions on host directory
chmod 777 ./work

# Option 2: Run container as your current user
docker run --rm -it --user $(id -u):$(id -g) \
  -e CLAUDE_CODE_OAUTH_TOKEN=your-token \
  -e API_KEY=your-api-key \
  -v ./work:/workspace \
  ghcr.io/desplega-ai/agent-swarm-worker

# Option 3: Create the file on the host first
touch ./work/.mcp.json
chmod 666 ./work/.mcp.json
```

### Architecture

The Docker worker image uses a multi-stage build with two publishable targets:

1. **Builder stage**: Compiles `src/cli.tsx` into a standalone binary
2. **`worker-slim` target** (`:slim` tag): Ubuntu 24.04 with all four harness CLIs and the core agent tooling — for CI and E2E
3. **`worker-full` target** (default, `:latest` tag): adds the full development environment below (build toolchain, Playwright Chromium + `agent-browser`, postgres/redis servers, glab)

**Pre-installed tools** (full image; `:slim` drops build tools, `glab`, `bjq`, `vim`, `fuse3`, Playwright, and the postgres/redis servers):

- **Languages**: Python 3, Node.js 22, Bun
- **Build tools**: gcc, g++, make, cmake
- **CLI tools**: GitHub CLI (`gh`), GitLab CLI (`glab`), sqlite3
- **Agent tools**: `wts` (git worktree manager)
- **Utilities**: git, git-lfs, vim, nano, jq, bjq (experimental, for large JSON files), curl, wget, ssh, fuse3
- **Runtime user**: Agent processes run as the non-root `worker` user without
  passwordless sudo. Bake additional system packages into the worker image or
  install them from a root-run startup script before the entrypoint drops
  privileges. The entrypoint restores worker ownership of `/home/worker/.claude`
  after privileged credential and skill setup so harness session files remain writable.

**Volumes:**

- `/workspace/personal` - Agent's personal workspace (isolated per agent)
- `/workspace/shared` - Shared workspace between all agents
- `/logs` - Session logs

### Startup Scripts

Run custom initialization before the worker starts. Place a script at `/workspace/start-up.*`:

**Supported formats** (priority order):
- `start-up.sh` / `start-up.bash` - Bash scripts
- `start-up.js` - Node.js scripts
- `start-up.ts` / `start-up.bun` - Bun/TypeScript scripts

**Interpreter detection:**
1. Shebang line (e.g., `#!/usr/bin/env bun`)
2. File extension (`.ts` -> bun, `.js` -> node, `.sh` -> bash)

**Error handling:**
- `STARTUP_SCRIPT_STRICT=true` - Container exits if script fails
- `STARTUP_SCRIPT_STRICT=false` - Logs warning and continues

**Example: Install dependencies available to the worker user**

```bash
#!/bin/bash
# /workspace/start-up.sh

echo "Installing dependencies..."
if [ -f "package.json" ]; then
    bun install
fi
```

Startup scripts run as the non-root `worker` user after the container drops privileges. Use them for repo-local setup (`bun install`, config files, caches, exports), not for package-manager operations. If you need additional system packages, bake them into the worker image or run a root-owned bootstrap step before the entrypoint switches users.

**Example: TypeScript setup**

```typescript
#!/usr/bin/env bun
// /workspace/start-up.ts

console.log("Running startup...");
await Bun.$`bun install`;

if (!process.env.API_KEY) {
  console.error("ERROR: API_KEY not set");
  process.exit(1);
}
```

---

## Server Deployment (systemd)

Deploy the MCP server to a Linux host with systemd.

### Prerequisites

- Linux with systemd
- Bun installed (`curl -fsSL https://bun.sh/install | bash`)

### Install

```bash
git clone https://github.com/desplega-ai/agent-swarm.git
cd agent-swarm
sudo bun deploy/install.ts
```

This will:
- Copy files to `/opt/agent-swarm`
- Create `.env` file (edit to set `API_KEY`)
- Install systemd service with health checks every 30s
- Start the service on port 3013

### Update

```bash
git pull
sudo bun deploy/update.ts
```

### Management

```bash
# Check status
sudo systemctl status agent-swarm

# View logs
sudo journalctl -u agent-swarm -f

# Restart
sudo systemctl restart agent-swarm

# Stop
sudo systemctl stop agent-swarm
```

---

## Graceful Shutdown & Task Resume

Agent Swarm supports graceful task handling during deployments and container restarts.

### How It Works

When a worker container receives SIGTERM (e.g., during `docker-compose down` or Kubernetes rollout):

1. **Grace period starts** - Worker waits for active tasks to complete (default: 30s, configurable via `SHUTDOWN_TIMEOUT`)
2. **Tasks are paused** - Any tasks still running after the grace period are marked as `paused` (not `failed`)
3. **State preserved** - Task progress and context are saved to the database
4. **On restart** - Worker automatically fetches and resumes its paused tasks with full context

### Task States During Shutdown

| State | Description |
|-------|-------------|
| `in_progress` | Task completes normally if it finishes within grace period |
| `paused` | Task is paused for resume after restart |
| `failed` | Only used if pause API fails (fallback) |

### Configuration

```bash
# Grace period before force-pausing tasks (milliseconds)
SHUTDOWN_TIMEOUT=30000

# Docker compose stop grace period (should be >= SHUTDOWN_TIMEOUT + buffer)
stop_grace_period: 60s
```

### Resume Behavior

When a worker starts, it:

1. Registers with the MCP server
2. Checks for paused tasks assigned to its `AGENT_ID`
3. Resumes each paused task with context:
   - Original task description
   - Previous progress (if any was saved)
   - Notification that this is a resumed task

### API drain

Off by default. Set `API_DRAIN_MAX_MS` (for example `30000`) to turn it on. With it on, the API does not close the moment it gets SIGTERM. It first drains:

1. It keeps serving, but dispatches no new work: HTTP `/api/poll`, MCP `poll-task`, and `task-action` claim and accept all refuse. Creating tasks still works.
2. It adds `X-Swarm-Draining: 1` to every response.
3. A worker that sees the header supersedes each in-flight task right away (reason `graceful_shutdown`, the same resume follow-up as the worker's SIGTERM handoff) and takes no new work. It still exits on its own SIGTERM.
4. The API closes when every task it saw in flight on a live worker has left `in_progress`, or after `API_DRAIN_MAX_MS` (default `0`, which means no drain; max `120000`). With nothing in flight it closes at once.

Orchestrators such as Docker Compose stop the API and the workers together, so a worker's SIGTERM handoff can run after the API is gone and the task falls through to the heartbeat sweep. The drain makes the handoff happen while the API is still up.

Enable it where the API and the workers are stopped together. It also applies to an API-only restart: while it is on, every live worker supersedes its in-flight tasks when the API gets SIGTERM, tasks that would otherwise have kept running. Leave it off for local dev and for API-only rolls.

Keep the API's `stop_grace_period` above `API_DRAIN_MAX_MS` plus the time the API needs to close (a few seconds). Workers older than this feature do not hand off on the header, so the API waits the full cap when they hold tasks.

### Best Practices

- **Use stable Agent IDs** - Set explicit `AGENT_ID` for each worker to enable resume after restarts
- **Save progress regularly** - Workers should call `store-progress` during long tasks
- **Test deployments** - Verify tasks resume correctly in staging before production

---

## Memory defaults

API retrieval defaults enable hybrid search and graph expansion, with `MEMORY_DEMOTION_FLOOR=0.5` demoting only memories the agents rated wrong (`1.0` disables demotion). On the API and workers, unset `MEMORY_RATERS` enables `implicit-citation,explicit-self`; set it explicitly empty to disable all raters. The `llm` rater remains opt-in. Without embedding credentials, search falls back to full-text search, then recency when full-text search is unavailable.

The bundled agent-fs service uses version 0.18.67. Provisioning seeds agent display names for readable file ownership.

## Environment Variables

> For the complete reference of all environment variables, see [environment variables reference](https://docs.agent-swarm.dev/docs/reference/environment-variables).

### Docker Worker Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `HARNESS_PROVIDER` | No | Fleet harness: `claude`, `codex` for OpenAI, or `pi` for OpenRouter and AWS Bedrock (alpha). Defaults to `pi` when `OPENROUTER_API_KEY` is set and neither `ANTHROPIC_API_KEY` nor `CLAUDE_CODE_OAUTH_TOKEN` is set; otherwise `claude`. |
| `CLAUDE_CODE_OAUTH_TOKEN` | One of four | Claude Code OAuth token (run `claude setup-token`). Supports comma-separated values for [multi-credential load balancing](https://docs.agent-swarm.dev/docs/reference/environment-variables#multi-credential-support). `ANTHROPIC_API_KEY` is also accepted for Claude. |
| `OPENAI_API_KEY` | One of four | OpenAI credential for the `codex` harness. Also enables workflow LLM nodes and optional memory embeddings. |
| `OPENROUTER_API_KEY` | One of four | OpenRouter credential for the `pi` harness and workflow LLM nodes. Use `OPENROUTER_BASE_URL` for a compatible gateway. |
| `AWS_REGION` | One of four | Region for AWS Bedrock (alpha). Also set `MODEL_OVERRIDE=amazon-bedrock/<model-id>` and provide the standard AWS credential chain. Alpha: session summaries, memory rating, spend tracking and model tiers may be missing on Bedrock. |
| `MODEL_OVERRIDE` | Provider-specific | OpenRouter model slug or `amazon-bedrock/<model-id>` for Bedrock. Leave empty for provider defaults. |
| `API_KEY` | Yes | API key for MCP server |
| `WORKER_TOKEN_EXCHANGE` | No | `true` makes the container trade the shared `API_KEY` for its own worker token when it starts (default: `false`). Needs `AGENT_ID`. See [Move workers to their own token](https://docs.agent-swarm.dev/docs/ui/configuration#move-workers-to-their-own-token). |
| `AGENT_ID` | No | Agent UUID (assigned on join if not set). **Keep stable for task resume.** |
| `AGENT_ROLE` | No | Role: `worker` (default) or `lead` |
| `AGENT_NAME` | No | Display name for the agent (auto-generated if not set) |
| `MCP_BASE_URL` | No | MCP server URL (default: `http://host.docker.internal:3013`) |
| `WORKER_API_READY_TIMEOUT_SECONDS` | No | Positive-integer deadline for the entrypoint to reach `${MCP_BASE_URL}/health` before provider setup (default: `90`). This bootstrap-only setting must be present in the container environment. |
| `MULTI_RUNTIME_ENABLED` | No | Allow multiple worker processes to serve one logical `AGENT_ID` (default: `true`). Set consistently on the API server and every worker; shared-agent runtimes need compatible workspace state. |
| `SESSION_ID` | No | Log folder name (auto-generated if not provided) |
| `SYSTEM_PROMPT` | No | Custom system prompt text |
| `SYSTEM_PROMPT_FILE` | No | Path to system prompt file |
| `STARTUP_SCRIPT_STRICT` | No | Exit on startup script failure (default: `false`) |
| `SHUTDOWN_TIMEOUT` | No | Grace period in ms before pausing tasks (default: `30000`) |
| `MAX_CONCURRENT_TASKS` | No | Maximum parallel tasks per worker (default: `1`) |
| `SWARM_URL` | No | Base domain for service URLs (default: `localhost`) |
| `LEAD_PORT` | No | Host port for lead service (default: `3020`). Example — adjust to your setup. In isolated network namespaces all services can share the same port. |
| `WORKER1_PORT` | No | Host port for worker-1 service (default: `3021`). Example — see `LEAD_PORT`. |
| `WORKER2_PORT` | No | Host port for worker-2 service (default: `3022`). Example — see `LEAD_PORT`. |
| `GITHUB_TOKEN` | No | GitHub token for git operations |
| `GITHUB_EMAIL` | No | Git commit email (default: `worker-agent@desplega.ai`) |
| `GITHUB_NAME` | No | Git commit name (default: `Worker Agent`) |
| `SENTRY_AUTH_TOKEN` | No | Sentry Organization Auth Token for issue investigation |
| `SENTRY_ORG` | No | Sentry organization slug |

### Server Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | Port for MCP HTTP server | `3013` |
| `API_KEY` | API key for server authentication. Generate it with `openssl rand -hex 32`; the API logs a warning at startup when it is an example value from the docs | - |
| `MCP_BASE_URL` | Internal/worker-facing API base (also used by the setup command) | `https://api.desplega.agent-swarm.dev` |
| `PUBLIC_MCP_BASE_URL` | Public, externally-reachable API origin for OAuth redirect URIs + webhook URLs. Defaults to `MCP_BASE_URL` | Falls back to `MCP_BASE_URL` |
| `SWARM_URL` | Base domain for service discovery | `localhost` |
| `APP_URL` | Dashboard URL for Slack message links | - |
| `ENV` | Environment mode (`development` adds prefix to Slack agent names) | - |
| `SCHEDULER_INTERVAL_MS` | Polling interval for scheduled tasks | `10000` |
| `API_DRAIN_MAX_MS` | Max wait (ms) for workers to hand off in-flight tasks when the API stops. Off by default; set it (e.g. `30000`, max `120000`) to turn the drain on. See [API drain](#api-drain) | `0` |
| `MULTI_RUNTIME_ENABLED` | Track multiple worker runtime instances independently for one logical agent. Set consistently on the API server and every worker. | `true` |
| `RUNTIME_STALE_THRESHOLD_MIN` | Minutes without runtime traffic before an active runtime stops counting and the heartbeat sweep retires it. | `5` |
| `DATABASE_PATH` | SQLite database file path | `./agent-swarm-db.sqlite` |
| `MIGRATIONS_DIR` | Directory for packaged `.sql` migrations in compiled-binary deployments. Bun virtual-filesystem paths select this directory explicitly; a missing or empty directory stops a fresh database from booting without its baseline schema. Docker sets it to `/app/migrations`. | - |
| `PAGE_SESSION_SECRET` | HMAC secret for authenticated page-session cookies; never falls back to `API_KEY` | Persisted in `<data-dir>/.page-session-secret` when unset |
| `PAGE_SESSION_SECRET_FILE` | Absolute path to a file containing the page-session secret (Docker/k8s secret mount) | - |
| `OPENAI_API_KEY` | OpenAI key for memory embeddings (optional) | - |
| `CAPABILITIES` | Comma-separated capability flags gating which MCP tool groups the server registers | `core,task-pool,scripts,config,mcp,profiles,scheduling,memory,workflows,pages,metrics,kv,slack,tracker,skills,repo` |

> **Capabilities:** `prompt-templates`, `messaging`, `swarm-x`, `agentmail`, and `kapso` are **disabled by default** — add them to `CAPABILITIES` to enable. Setting `CAPABILITIES` replaces the whole default list (it is not additive). **Upgrade seed:** if an explicit `CAPABILITIES` env value is present and no global swarm-config `CAPABILITIES` row exists, boot backfills the previously always-registered groups (`core`, `config`, `scripts`, `mcp`, `slack`, `tracker`, `skills`, `repo`) into an auto-seeded, operator-editable swarm-config row so legacy explicit lists don't silently lose those tools. Edit or delete that row to take full control — once it exists the seed never touches it again. The value can also be stored as a global swarm-config entry, which overrides the env var at server creation. Capability flags shape the externally exposed MCP tool list only — they are not feature kill-switches: the scripts SDK bridge always sees the full tool surface (governed by its own allowlist), and HTTP REST routes are generally not gated. See [MCP.md](./MCP.md) for the tool-to-capability mapping.

> **Split / Helm deploys:** In topologies where `MCP_BASE_URL` points at an internal/cluster address (e.g. a Kubernetes Service DNS name reachable only inside the cluster), set `PUBLIC_MCP_BASE_URL` to the public ingress origin. OAuth redirect URIs and webhook URLs handed to external providers (Linear, Jira, GitHub) are built from `PUBLIC_MCP_BASE_URL` when it is set, falling back to `MCP_BASE_URL` otherwise.

### Codex ChatGPT OAuth

Codex workers support three auth paths:

1. `OPENAI_API_KEY`
2. Pre-seeded `~/.codex/auth.json`
3. ChatGPT OAuth stored in the swarm config store as pooled `codex_oauth_<slot>` entries

For Docker Compose deployments, the ChatGPT OAuth flow happens on your laptop, not inside the worker container:

```bash
bun run src/cli.tsx codex-login --api-url https://your-swarm.example.com --api-key <api-key>
```

That command completes the browser OAuth flow locally and stores the credential in the swarm API config store. The default behavior picks the next free pool slot (`codex_oauth_0`, `codex_oauth_1`, ...), and you can pin a specific slot with `--slot <n>` for any integer from `0` through `100`. Then restart codex workers. On boot, `docker-entrypoint.sh` enumerates the stored `codex_oauth_<slot>` entries from the API and writes the selected credential to `/home/worker/.codex/auth.json` automatically.

Pool health is coordinated centrally. Task-time revalidation and the locked `POST /api/oauth/keep-warm/codex` sweep use the same refresh-lock path, so rarely-used slots still refresh every 5 days (`CODEX_OAUTH_KEEP_WARM_MAX_AGE_HOURS`) without racing the runner. If OpenAI rejects a refresh, the worker now fails fast with the upstream auth error instead of silently starting Codex on a stale pool auth file.

Worker requirements for this path:

- `HARNESS_PROVIDER=codex`
- `API_KEY=<same swarm API key used by the API server>`
- `MCP_BASE_URL=<URL the worker container can use to reach the same swarm API>`
- stable `AGENT_ID`

Your laptop can use a public API URL while containers use an internal one, as long as both point to the same swarm API and database.

#### Codex app-server steering

Each task starts a fresh `codex app-server` inside its isolated task runner.
The official worker image sets `CODEX_PATH_OVERRIDE=/usr/bin/codex` to select
the installed CLI. Custom images must provide a CLI with app-server support.

With `STEERING_ENABLED=true` (or `1`), `steer` sends native `turn/steer` input
to the active turn. `queue` holds input until the current turn ends and marks
it delivered only when Codex accepts the next turn. Messages left pending when
the session ends remain eligible for promotion to follow-up tasks. Cancellation
uses the native turn interrupt request, with process-group termination if the
request cannot finish within the grace period.

The image still registers `agent-swarm codex-hook` for `SessionStart`,
`PostToolUse`, and `Stop` in `/etc/codex/requirements.toml` for legacy
`codex exec` sessions. App-server sessions disable steering delivery in the
hook to avoid duplicates. The image also registers it for `PreToolUse` (`Bash` and
`apply_patch` calls), in every session mode, to block `gh pr create|edit` when the PR body for a public repo
carries internal identifiers and to report native calls to extensions with `toolSources: ["native"]`. No shared app-server daemon is required; task continuity
uses the swarm context preamble.

---

## Slack Integration

Enable Slack for task creation and agent communication via direct messages.

Files shared with the bot, and files fetched by task-scoped `slack-read` or `slack-download-file` calls, are stored through the file provider as task attachments. Workers fetch them with the returned command and need no disk shared with the API. Without a task, downloads remain on the API server: mount the shared volume at the fallback path if workers need to read those files (see the volume comments in `docker-compose.example.yml`).

### Setup

1. Create a Slack App at https://api.slack.com/apps (or import `slack-manifest.json` from the repo root)
2. Enable Socket Mode (for real-time events without public webhooks)
3. Enable Interactivity and Agent View
4. Add required scopes: `app_mentions:read`, `assistant:write`, `channels:history`, `channels:manage`, `channels:read`, `chat:write`, `chat:write.customize`, `chat:write.public`, `commands`, `files:read`, `files:write`, `groups:history`, `groups:read`, `groups:write`, `im:history`, `im:read`, `im:write`, `mpim:history`, `mpim:read`, `mpim:write`, `reactions:write`, `users:read`
   After changing scopes or event subscriptions in `slack-manifest.json`, apply the updated manifest to the Slack app and reinstall the app to the workspace for the changes to take effect.
5. Subscribe to bot events: `app_mention`, `assistant_thread_started`, `assistant_thread_context_changed`, `entity_details_requested`, `message.channels`, `message.groups`, `message.im`, `message.mpim`
6. Install to workspace and copy tokens

### Configuration

Set `SLACK_MODE=http` to receive Slack over signed HTTP instead of Socket Mode. The
API serves one request URL, `POST /api/integrations/slack/events`, for events, slash
commands and interactivity. It needs `SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET`, never
reads `SLACK_APP_TOKEN`, and opens no socket. Each request is verified (HMAC v0 over the
raw body, timestamp within 5 minutes) before any work; a delivery for another workspace
is refused with 403, and events are stored before the 200, so a Slack retry never
creates a second task. HTTP mode is also the way to run several swarms against one
Slack app without Socket Mode cross-delivery. Invalid mode values leave Slack
unavailable and never fall back to a socket.

In the Slack app manifest, set `settings.socket_mode_enabled: false` and point the
request URLs at your public API (`<API>` is the swarm's public base URL):

```json
{
  "features": {
    "slash_commands": [
      { "command": "/agent-swarm-status", "url": "<API>/api/integrations/slack/events", "description": "Check status of available agents", "should_escape": false },
      { "command": "/agent-swarm-help", "url": "<API>/api/integrations/slack/events", "description": "Show help for using the Agent Swarm bot", "should_escape": false }
    ]
  },
  "settings": {
    "event_subscriptions": { "request_url": "<API>/api/integrations/slack/events" },
    "interactivity": { "is_enabled": true, "request_url": "<API>/api/integrations/slack/events" },
    "socket_mode_enabled": false
  }
}
```

```bash
# Socket Mode (default)
SLACK_MODE=socket
SLACK_BOT_TOKEN=xoxb-...      # Bot User OAuth Token
SLACK_APP_TOKEN=xapp-...      # App-Level Token (Socket Mode)
SLACK_SIGNING_SECRET=...      # Signing Secret (optional for Socket Mode)

# Disable Slack (if not using)
SLACK_DISABLE=true

# One persistent task tree plus streamed outcome cards (default: true)
# SLACK_RENDER_V2=true

# Optional: Populate Work Object flexpanes (default: false)
# SLACK_WORK_OBJECTS_ENABLED=true

# Optional: Filter allowed users
SLACK_ALLOWED_EMAIL_DOMAINS=company.com,partner.com  # Comma-separated email domains
SLACK_ALLOWED_USER_IDS=U12345678,U87654321           # Comma-separated user IDs to always allow

# Optional: Keep the bot out of external Slack Connect channels (default: false)
# Alerts go to SLACK_ALERTS_CHANNEL.
# SLACK_BLOCK_EXTERNAL_CHANNELS=true

# Optional: Additive thread buffering (batch non-mention thread messages, default: true)
# ADDITIVE_SLACK=false
# ADDITIVE_SLACK_BUFFER_MS=10000

# Optional: Require @mention for thread follow-up routing (default: false)
# By default, replies to swarm-started thread roots also auto-route as follow-ups.
# SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION=true

# Optional: Wake on thread replies that @mention another user, not the bot (default: false)
# SLACK_THREAD_WAKE_ON_ANY_MESSAGE=true

# Steer an in-progress task from Slack thread replies (default: lead).
# Values: off | lead | all. Explicit off preserves normal follow-up task routing.
# SLACK_THREAD_STEERING=lead
# SLACK_THREAD_STEERING_MODE=steer  # steer (default) | queue

# Optional: raw Claude queued steering. 0/false/off/no turns it off on either transport.
# With CLAUDE_TRANSPORT=cli, unset auto-probes stock Claude >= 2.1.205, false values
# keep `-p` and 1/true/on/yes forces stream-json input.
# CLAUDE_QUEUE_STEERING=off

# Task steering is enabled by default. Set `false`/`0` (API + worker containers)
# to disable steering MCP/UI surfaces and worker delivery. History reads, in-flight
# worker callbacks, and terminal promotion work regardless.
# STEERING_ENABLED=true
```

### Work Object flexpanes (opt-in)

Set `SLACK_WORK_OBJECTS_ENABLED=true` on the API to handle `entity_details_requested` with `entity.presentDetails`. The default is off. Apply the updated `slack-manifest.json` and reinstall the Slack app as described above, and enable Work Object Previews in the Slack app settings.

The supported reference is `external_ref: { "type": "task", "id": "<full task UUID>" }` with `entity_type: "slack#/entities/task"` and `url: "<APP_URL>/tasks/<full task UUID>"`. The pane reads the task's current title, description, status, assignee, timestamps, and result/failure/progress. It respects the Slack user filters below and only serves tasks whose `slackChannelId` matches the requesting event's channel. Forwarded cards in other channels and tasks without Slack context receive a restricted view. Unknown references (including file, item, and content_item references), missing tasks, and lookup failures receive explicit error views.

This flag enables the details handler; task notifications continue to use their existing rendering. To test manually after applying the manifest, reinstalling, and enabling the flag:

1. Choose an existing Slack task and its original channel. Using the app's bot token, post a test card with `chat.postMessage` in that channel, with `text` and this `metadata` (replace the placeholders):

   ```json
   {
     "entities": [{
       "entity_type": "slack#/entities/task",
       "external_ref": { "type": "task", "id": "<task UUID>" },
       "url": "<APP_URL>/tasks/<task UUID>",
       "entity_payload": { "attributes": { "title": { "text": "Task flexpane test" } } }
     }]
   }
   ```

2. Click the card and confirm the pane shows the task's current data. Refresh after the task changes and confirm it updates. If no `entity_details_requested` event arrives, record that outcome: Slack's [implementation guide](https://docs.slack.dev/messaging/work-objects-implementation/#flexpane-implementation) documents the flexpane through unfurls and does not explicitly guarantee event delivery for postMessage-only cards. Adding link unfurls requires a separate decision and implementation.
3. Post a card with an unknown reference, then click it and confirm an error view replaces the spinner. A task from another channel must show a restricted view.
4. Unset the flag (and reload the API configuration or restart) to disable details handling.

### User Filtering

By default, all Slack users can interact with the bot. To restrict access:

- **Email domains**: Only users with matching email domains can send messages
- **User ID whitelist**: Specific user IDs are always allowed (useful for admins or service accounts)

If both are set, a user must match **either** an allowed domain **or** be in the user ID whitelist.

---

## GitHub App Integration

Enable GitHub webhooks for automated task creation from PR reviews and issue assignments.

### Setup

1. Create a GitHub App at https://github.com/settings/apps/new (GitHub Enterprise Server: `https://<host>/settings/apps/new`, and set `GITHUB_URL=https://<host>` on the API and every worker; see the GitHub integration docs)
2. Set webhook URL to your server: `https://your-server.com/github/webhook`
3. Generate a webhook secret
4. (Optional) Generate a private key for bot reactions

### Configuration

```bash
# Required for GitHub webhooks
GITHUB_WEBHOOK_SECRET=your-webhook-secret

# Optional: Disable GitHub integration
GITHUB_DISABLE=true

# Optional: Bot name for @mentions (default: agent-swarm-bot)
GITHUB_BOT_NAME=your-bot-name

# Optional: Enable bot reactions (requires GitHub App)
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY=-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----
# Or use base64-encoded private key:
GITHUB_APP_PRIVATE_KEY=base64-encoded-key
```

### Supported Events

| Event | Action |
|-------|--------|
| PR assigned to bot | Creates task for lead agent |
| Review requested from bot | Creates review task |
| PR/Issue comment @mentioning bot | Creates task with context |
| Issue assigned to bot | Creates task for lead agent |

### Bot Reactions

If GitHub App credentials are provided, the bot reacts with 👀 to the comment, issue, PR, or review that pinged it. Without an App, it uses `GITHUB_TOKEN` (a PAT with write access to issues and pull requests) and the reaction appears as that user. Additionally, a 👀 reaction is automatically added to the originating GitHub entity (comment, issue, PR, or review) when an agent picks up a GitHub-sourced task.

---

## Sentry Integration

Docker workers include `sentry-cli` pre-installed, enabling agents to investigate and triage Sentry issues directly.

### Setup

1. Create an Organization Auth Token at `https://sentry.io/settings/{org}/auth-tokens/` with scopes:
   - `event:read` - Read issues and events
   - `project:read` - Read project data
   - `org:read` - Read organization info

2. Add to `.env.docker` or `.env`:
   ```bash
   SENTRY_AUTH_TOKEN=your-auth-token
   SENTRY_ORG=your-org-slug
   ```

3. Verify authentication in a worker:
   ```bash
   sentry-cli info
   ```

### Agent Commands

| Command | Description |
|---------|-------------|
| `/investigate-sentry-issue <url-or-id>` | Investigate a Sentry issue, get stacktrace, and triage |

### Usage

Workers can use the `/investigate-sentry-issue` command to:
- Get issue details and stacktraces
- Analyze breadcrumbs and context
- Resolve, mute, or unresolve issues

Example:
```
/investigate-sentry-issue https://sentry.io/organizations/myorg/issues/123456/
```

Or just the issue ID:
```
/investigate-sentry-issue 123456
```

---

## System Prompts

Customize Claude's behavior with system prompts for worker and lead agents.

### CLI Usage

```bash
# Inline system prompt
bunx @desplega.ai/agent-swarm worker --system-prompt "You are a Python specialist."

# System prompt from file
bunx @desplega.ai/agent-swarm worker --system-prompt-file ./prompts/python-specialist.txt

# Same options work for lead agent
bunx @desplega.ai/agent-swarm lead --system-prompt "You are a project coordinator."
bunx @desplega.ai/agent-swarm lead --system-prompt-file ./prompts/coordinator.txt
```

### Docker Usage

```bash
# Using inline system prompt
docker run --rm -it \
  -e CLAUDE_CODE_OAUTH_TOKEN=your-token \
  -e API_KEY=your-api-key \
  -e SYSTEM_PROMPT="You are a Python specialist." \
  ghcr.io/desplega-ai/agent-swarm-worker

# Using system prompt file
docker run --rm -it \
  -e CLAUDE_CODE_OAUTH_TOKEN=your-token \
  -e API_KEY=your-api-key \
  -e SYSTEM_PROMPT_FILE=/workspace/prompts/specialist.txt \
  -v ./work:/workspace \
  ghcr.io/desplega-ai/agent-swarm-worker
```

### Priority

- CLI flags > Environment variables
- Inline text (`SYSTEM_PROMPT`) > File (`SYSTEM_PROMPT_FILE`)

---

## Publishing (Maintainers)

```bash
# Requires gh CLI authenticated
bun deploy/docker-push.ts
```

This builds, tags with version from package.json + `latest`, and pushes to GHCR.


## Built-in API CORS

**Breaking change:** unset or blank `CORS_ALLOWED_ORIGINS` now uses a restrictive hosted/dev allowlist. Custom dashboards must set `CORS_ALLOWED_ORIGINS=https://dashboard.example.com` on the API (use the actual SPA origin). A nonblank custom list replaces the defaults.

Defaults: `https://*.agent-swarm.dev,https://*.agent-swarm.cloud,http://localhost:5274,http://127.0.0.1:5274,http://[::1]:5274,https://ui.swarm.localhost:1355`.

For intentional compatibility only, `CORS_ALLOW_ANY_ORIGIN=true` allows any origin for non-credentialed requests only. Bearer-token clients from unlisted origins must use `credentials: "omit"`. Cookie-authenticated responses, including page JSON and `/@swarm/api/*`, always require an allowlisted origin for credentialed CORS. The API warns once per process when enabled, at startup or first request. Denied-origin logs name the rejected origin and the allowlist setting. Only CORS_ALLOWED_ORIGINS is reloadable through Settings → Configuration. CORS_ALLOW_ANY_ORIGIN is deployment-only: set it in the API environment and restart. Runtime config writes reject it, and legacy stored values are ignored at startup and reload.

See the [Kubernetes CORS guide](https://docs.agent-swarm.dev/docs/guides/kubernetes#cors) for ingress and preflight diagnostics. CORS limits browser response access; authentication and CSRF protections remain necessary.
