# Full Agent Swarm + agent-fs on agent-env

One [agent-env](https://www.npmjs.com/package/@desplega.ai/agent-env) Compose instance with:

- the agent-swarm API, dashboard, and 2 Claude workers, built from this checkout;
- agent-fs (published image `ghcr.io/desplega-ai/agent-fs:0.18.48`, the version the repo's compose files pin) on MinIO.

The API registers itself with agent-fs on boot. It creates the shared org and drive and gives each worker its own agent-fs key. No agent-fs wiring is manual.

| File | Purpose |
| --- | --- |
| `agent-env.json` | Compose provider, 3 HTTP routes, 1200 s startup timeout, no dotenv autoload |
| `compose.full-stack.yaml` | 7 services: `minio`, `minio-init`, `fs`, `api`, `ui`, `worker-1`, `worker-2` |
| `check.mjs` | End-to-end health checks (Node 22, no dependencies) |

Telemetry is off: `ANONYMIZED_TELEMETRY=false` is set on the API, both workers and agent-fs. Slack and GitHub are disabled.

## Prerequisites

- Docker Engine + Compose plugin, Node 22.19+, `curl`.
- `npm install -g @desplega.ai/agent-env@0.7.0`
- An amd64 host: the agent-fs image is published for amd64 only.
- About 25 GB free disk for the first build (see "Host resources").
- For a public preview: a box with Caddy set up for `*.<domain>` per agent-env's `docs/public-previews.md`.

## Bring it up

Run every `agent-env` command from the repo root and pass `--config deploy/agent-env/agent-env.json` where shown. The secret store belongs to the directory you run from, and agent-env uses it as the Compose project directory, so the build contexts resolve to the repo root.

```sh
git clone --depth 1 https://github.com/desplega-ai/agent-swarm ~/swarm-full
cd ~/swarm-full

# Generated secrets, kept in a 0600 file outside the checkout for check.mjs.
umask 077; mkdir -p ~/.config/swarm-full
printf 'API_KEY=%s\nMINIO_ROOT_USER=swarmfs\nMINIO_ROOT_PASSWORD=%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 24)" > ~/.config/swarm-full/secrets.env
set -a; . ~/.config/swarm-full/secrets.env; set +a
for k in API_KEY MINIO_ROOT_USER MINIO_ROOT_PASSWORD; do agent-env env set "$k" --from-env "$k"; done

# Claude token: from a file, never on the command line.
agent-env env set CLAUDE_CODE_OAUTH_TOKEN < /path/to/claude-token-file
agent-env env list   # names only: API_KEY CLAUDE_CODE_OAUTH_TOKEN MINIO_ROOT_PASSWORD MINIO_ROOT_USER

# Local only:
agent-env up --name swarm-full --local --config deploy/agent-env/agent-env.json
# Or with a public preview on a Caddy box:
agent-env up --name swarm-full --local --public <domain> --config deploy/agent-env/agent-env.json
```

The first `up` builds 3 images (API, dashboard, worker-slim). Builds do not count toward the 1200 s startup timeout. After the build, first boot waits for agent-fs to download its local embedding model.

## Secrets (names only)

| Name | Where it comes from |
| --- | --- |
| `API_KEY` | Generated above (`openssl rand -hex 32`). Swarm API key for the API, workers, dashboard login and `check.mjs`. |
| `MINIO_ROOT_USER` | Generated above (fixed label `swarmfs`). MinIO root user, also agent-fs's S3 access key. |
| `MINIO_ROOT_PASSWORD` | Generated above (`openssl rand -hex 24`). MinIO root password, also agent-fs's S3 secret. |
| `CLAUDE_CODE_OAUTH_TOKEN` | `claude setup-token` on a Claude subscription account. Both workers and the API share it, so usage counts against that one subscription. |

`compose.full-stack.yaml` fails fast (`required variable ... is missing`) if any of the four is not set. No other credential is needed: workers run without `GITHUB_TOKEN`.

## Routes and public hostnames

| Service | Public URL (`--public <domain>`) | Local route |
| --- | --- | --- |
| API | `https://swarm-full.<domain>` | `swarm-full.localhost:4313` |
| Dashboard | `https://swarm-full--ui.<domain>` | `swarm-full.localhost:4574` |
| agent-fs | `https://swarm-full--fs.<domain>` | `swarm-full.localhost:4743` |

agent-env gives the bare `<name>.<domain>` host to the first published service in Compose's alphabetical order, so the service names `api` < `fs` < `ui` matter. The compose file feeds these URLs into `PUBLIC_MCP_BASE_URL`, `APP_URL`, `CORS_ALLOWED_ORIGINS` and `AGENT_FS_PUBLIC_URL`.

### Preview basic auth

With `--public`, all three routes sit behind the box Caddy's preview basic auth. The default snippet lets requests with `Authorization: Bearer ...` through, so the API, agent-fs and `check.mjs` work with their own keys.

`agent-env up --public` re-adds basic auth to the route on every restart, including `agent-env up swarm-full` after a `down`. Removing it by hand from the Caddy route file does not stick. To run without it, set `"public": { "domain": "<domain>", "auth": false }` in `agent-env.json`; that turns it off for the whole instance.

Caveat: the Bearer exemption is not validated by Caddy, and agent-fs `POST /auth/register` needs no auth. Anyone who sends a dummy Bearer header can create an agent-fs account on the `--fs` route (their own empty org, no access to the swarm org).

## Health checks

```sh
cd ~/swarm-full
agent-env list                                   # 3 routes, public hosts, state
AGENT_ENV_PUBLIC_DOMAIN=<domain> INSTANCE=swarm-full \
  node --env-file="$HOME/.config/swarm-full/secrets.env" deploy/agent-env/check.mjs
# Local only: set SWARM_API_URL and SWARM_FS_URL instead of AGENT_ENV_PUBLIC_DOMAIN.
```

`check.mjs` prints one `PASS` line per check and exits non-zero on the first failure:

1. API health: `GET /health` returns `status: ok`.
2. 2 workers registered: `GET /api/agents` lists both worker IDs from the compose file, not `offline`.
3. agent-fs wired: the swarm config holds `AGENT_FS_DEFAULT_ORG_ID`, `AGENT_FS_DEFAULT_DRIVE_ID` and worker 2's agent-scoped `AGENT_FS_API_KEY`, and agent-fs `/health` returns 200.
4. Dummy task completes: one pinned task per worker. Worker 1 replies `full-stack-ok`. Worker 2 writes a random nonce to `/full-stack-check/<nonce>.txt` on the swarm's shared agent-fs drive. Default wait is 600 s (`TASK_TIMEOUT_SECONDS`).
5. agent-fs read/write: the check reads that file back through the agent-fs route and compares the nonce.

Dashboard: open the dashboard URL, pass the preview password if any, then connect with the API URL and `API_KEY`.

Logs: `agent-env logs swarm-full --service api` (or `worker-1`, `fs`, ...).

## Stop and teardown

```sh
agent-env down swarm-full              # stop, keep data, remove the Caddy route
agent-env up swarm-full                # resume with saved values (re-adds preview auth)
agent-env rm swarm-full --purge        # remove containers, network, volumes, built images, Caddy route
for k in API_KEY CLAUDE_CODE_OAUTH_TOKEN MINIO_ROOT_USER MINIO_ROOT_PASSWORD; do agent-env env unset "$k"; done
rm -r ~/.config/swarm-full ~/swarm-full
docker builder prune --filter until=24h   # optional: build cache from this run
```

`rm --purge` deletes only resources this instance created. Shared base images (`oven/bun`, `ubuntu`, MinIO, agent-fs) stay unless removed by hand.

## Host resources (estimate, not measured)

| | RAM | CPU | Disk |
| --- | --- | --- | --- |
| First build | 4-6 GB peak | 4 vCPU: about 15-25 min | about 25 GB incl. build cache |
| Idle stack | about 2.5-3.5 GB (agent-fs with local embeddings about 1 GB) | under 0.5 vCPU | volumes start near 0 |
| 2 tasks running | about 5-7 GB (each Claude session 1-2 GB) | 2-4 vCPU bursts | grows with workspaces |

Plan for 8 GB RAM / 4 vCPU free.

## Limits

- One service block per worker: agent-env 0.7.0 rejects `scale` / `deploy.replicas`. Copy `worker-2` with a new `AGENT_ID` and volume to add one.
- agent-fs signed file previews point at MinIO (`S3_PUBLIC_ENDPOINT` unset), which is not published, so in-browser previews of agent-fs files do not load.
- agent-fs runs the published image, not source.

## Validation

Brought up on a Hetzner box with `--public`: both workers finished a Claude task and the agent-fs write/read round-trip passed (`check.mjs`, all 5 checks). That run used the files at the repo root; this copy differs only in its location and the `--config` path.
