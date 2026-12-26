# Local Testing

Reference doc for everything Claude (or any agent) needs to test Agent Swarm locally. Covers unit tests, E2E Docker, Docker entrypoint round-trips, MCP handshake, and UI verification.

Quick index:

- [Unit tests](#unit-tests)
- [Black-box E2E](#black-box-e2e-bun-run-e2e)
- [E2E with Docker](#e2e-with-docker) — [full local Docker procedure](./runbooks/local-e2e.md)
- [Docker entrypoint changes](#docker-entrypoint-changes)
- [MCP tool testing over HTTP](#mcp-tool-testing-over-http)
- [Dashboard UI](#dashboard-ui)
- [Port-conflict resolution](#port-conflict-resolution)

**Tag every API or worker you boot for a test.** Prefix the command with `DESPLEGA_TELEMETRY_ENV=test`, or pass `-e DESPLEGA_TELEMETRY_ENV=test` to `docker run`. An untagged boot outside a git checkout reports to telemetry as a production install; git checkouts default to development. Inside a swarm worker it also inherits that swarm's `SWARM_ORG_NAME`. `bun test`, `bun run e2e` and `bun run e2e:ui` tag themselves.

## Unit tests

Runner: `bun run test:root` (workspace root). Bun version: the one in `package.json` `packageManager` (CI installs exactly that; `bun scripts/check-bun-version.ts` asserts the Dockerfiles match it).

```bash
bun run test:root -- src/tests/<file>.test.ts          # one file (fastest inner loop)
bun run test:root                                      # local default: --changed=<merge-base> with CPU-aware --parallel
bun run test:root -- --all                             # full unit suite locally (~8 min on 16 cores; avoid by default)
bun run test:root -- --watch src/tests/<file>.test.ts
bun run test:root -- --parallel=4 --changed=$(git merge-base origin/main HEAD)   # explicit changed scope
bun run test:root -- --parallel=4 --shard=1/8                                    # CI shard 1 (CI also passes restored --timings files; PRs add --changed)
```

Agents and local sessions should run targeted tests by default: pass one file (`bun run test:root -- src/tests/<file>.test.ts`), rely on the unscoped `--changed` default (`bun run test:root`), or run `bun run check:local`. Use `--all` (or `SWARM_TEST_FULL=1` / `PRE_PUSH_FULL=1`) only when reproducing a CI failure or editing shared test infrastructure.

When `CI` and `GITHUB_ACTIONS` are unset, `scripts/run-bun-tests.sh` applies five local-only guardrails (in CI every argument passes straight through to `bun test` unchanged):

- **Scoped by default:** unscoped runs (no file target, `--changed`, `--shard`, `--watch`, `--all`, or `SWARM_TEST_FULL=1`) automatically add `--changed=$(git merge-base origin/main HEAD)`.
- **CPU-aware parallelism:** multi-file and full runs default to `--parallel=min(4, max(1, cores/2))` (override with `SWARM_TEST_PARALLEL` or an explicit `--parallel=N`).
- **Machine-wide lock:** multi-file, directory, filter, and full runs hold a validated `0700` per-user lock (`$XDG_RUNTIME_DIR/agent-swarm-tests/tests.lock` or `${XDG_CACHE_HOME:-$HOME/.cache}/agent-swarm-tests/tests.lock`, `flock` on Linux, `lockf -k` on macOS, bounded by `SWARM_TEST_LOCK_TIMEOUT`), shared with `scripts/pre-push-tests.sh`, so concurrent worktrees serialize instead of thrashing CPU and RAM. Override with `SWARM_TEST_NO_LOCK=1`.
- **Non-indexed temp directory:** exports a validated `0700` `TMPDIR` (`/tmp/as-t-<uid>.noindex` or a private `mktemp -d /tmp/as-XXXXXX` fallback, capped at 27 bytes for macOS Unix socket path limits, with `.metadata_never_index`) to keep test temp I/O out of macOS Spotlight. Override with `SWARM_TEST_KEEP_TMPDIR=1`.
- **Lighter workers:** sets `SWARM_SCRIPT_WARM_DEPTH=0` so isolated test files do not spawn 3 idle warm-spare `bun` subprocesses each, and pre-warms the SQLite migration template cache once via `scripts/warm-test-template.ts` (`AGENT_SWARM_TEST_TEMPLATE_PATH`).

`--parallel=N` runs each test file in its own worker process (it implies `--isolate`), so files cannot see each other's module mocks, globals, or leaked handles. `--changed=<ref>` selects test files whose import graph touches files changed since `<ref>`; always pass the **merge-base**, not `origin/main` itself, or every upstream commit counts as a change (0 files on a docs-only branch, ~20 files for a leaf tool edit). `--shard=N/M` splits files by count; CI adds `--timings=<file>` entries restored from the actions cache (per-file durations written by the previous green run's `--update-timings`, merged by the `save-timings` job; the `restore-timings` job resolves the snapshot once and every shard downloads the same artifact, so they always split the same file list) so the split is by total time. Nothing is committed; the first run after a cache wipe splits by count. Locally you can do the same with `--update-timings --timings=/tmp/timings.json`.

Before selecting tests, `scripts/pre-push-tests.sh` runs a file-backed Bun process through the production sandbox limits. When the probe exits 134, the hook sets `SWARM_SKIP_SANDBOX_SPAWN_TESTS=1` and skips only spawn-dependent tests in `scripts-runtime`, `script-workflows-runtime-e2e`, `scripts-mcp-e2e`, `sandboxed-process`, `scripts-runtime-identity`, and `slack-read-boundaries`; all other affected tests still run. `RLIMIT_NPROC` is enforced per UID, so even the sandbox's 4096-process ceiling can prevent Bun 1.4.0 from starting when host-wide swarm thread usage for the worker UID is already high. At runtime, an exit 134 before user code starts is classified as `capacity_exceeded` and retried twice with bounded backoff before it reaches the caller. CI does not set the skip variable and runs every sandbox test.

Conventions:

- The shared preload pins `MULTI_RUNTIME_ENABLED=false`, regardless of deployment settings inherited by the test runner. Multi-runtime tests explicitly set it to `"true"` for their cases and restore the prior value afterward; tests of the enabled product default explicitly delete it.
- **The suite does not inherit a swarm worker's env.** When `AGENT_ID`, `AGENT_SWARM_AGENT_ID` or `AGENT_SWARM_TASK_ID` is set, the preload keeps only the variables in `KEEP_IN_WORKER_SHELL` (`src/tests/preload.ts`) and gives child processes a separate `HOME` without CLI logins, so a test cannot start an agent that acts on the worker's own task. A new opt-in test flag needs an entry in that list to work in a worker shell. The `RUN_CLAUDE_*` live tests stay off there on purpose.
- Each test file uses an **isolated SQLite DB**: `./test-<name>.sqlite`. Call `initDb()` in `beforeAll`, `closeDb()` in `afterAll`. `src/tests/preload.ts` loads the pre-migrated template lazily on first `initDb()` call (cached under `$TMPDIR/agent-swarm-test-template/`, keyed by migrations + prompt registry + Bun version, and pre-warmed once per local multi-file run by `scripts/warm-test-template.ts`) so non-DB test files pay zero DB setup cost and `initDb()` costs a file read, not 276 migrations. `AGENT_SWARM_TEST_TEMPLATE_CACHE=0` bypasses the cache for a run (no read, no write); entries untouched for a day are pruned.
- Tests that need an HTTP surface use a **minimal `node:http` handler** — not the full `src/http.ts` server. Keeps startup cheap and isolates what's under test.
- **Never hard-code a port.** Helpers live in `src/tests/test-net.ts`: in-process `node:http` servers use `const port = await listenOnFreePort(server)`; `Bun.serve({ port: 0 })` servers read `server.port`; spawned `src/http.ts` children take `await getFreePort()` in `beforeAll` and wait with `waitForServer(url)` inside a hook given `SERVER_BOOT_HOOK_TIMEOUT_MS`. Under `--parallel` two files with the same literal collide and one of them hits "Server did not start within 60000ms".
- **A spawned Bun child must not outlive its run.** `afterAll` does not run when the run is killed. The preload sets `BUN_FEATURE_FLAG_NO_ORPHANS=1`, so a Bun child that inherits `process.env` exits when its parent dies. A spawn that builds its env from scratch passes `--no-orphans` itself, as `scripts/e2e/sut.ts` does.
- In `afterAll`, clean up the `.sqlite`, `-wal`, and `-shm` files — or the next run inherits stale state.
- **No global retry.** `bunfig.toml` does not set `retry`; a test that is timing-sensitive by design opts in with `test(name, fn, { retry: 2 })` and a comment saying why, so flakes stay visible.
- The pre-push hook (`prek.toml` -> `scripts/pre-push-tests.sh`) runs only the test files nearest to the change, picked by `scripts/pre-push-affected-tests.ts`: changed tests, then importers outward up to 40 test files per changed file (`PRE_PUSH_TESTS_BUDGET`), then tests that name a changed non-code file (and every `*migration*` test for a migration). It does not walk the whole `--changed` import graph, which reaches ~800 files from `src/types.ts`. It runs the full sharded suite when `PRE_PUSH_FULL=1` is set, when the preload or its preload-only `hang-watchdog*.ts` helpers, `bunfig.toml` or `tsconfig.json` changed, or when `origin/main` is missing. The Biome and Oxlint hooks (`scripts/pre-push-lint.sh`) lint only changed files unless `PRE_PUSH_FULL=1` or a linter config, `package.json` or `bun.lock` changed. If its sandbox spawn probe exits 134, it skips the spawn-dependent tests described above. Only one multi-file, directory, filter, or full test run (`scripts/pre-push-tests.sh`, `check:local`, or local `bun run test:root`) executes at a time per user on a machine: both scripts share a validated `0700` per-user lock (`$XDG_RUNTIME_DIR/agent-swarm-tests/tests.lock` or `${XDG_CACHE_HOME:-$HOME/.cache}/agent-swarm-tests/tests.lock`, `flock` on Linux or `lockf` on macOS), and a run from another worktree prints the sanitized owner and waits (bounded by `SWARM_TEST_LOCK_TIMEOUT`). Parallel agents that run the suite at the same time oversubscribe the CPU, and then tests that take 1 s alone exceed the 10 s timeout. Blocking; CI remains authoritative: PRs run the `--changed` set and the merge queue runs the full suite.

Memory-system tests have their own required suite (see [the memory test suite](./runbooks/memory-system.md#tests)).

Two RBAC suites spawn the **real** server as a subprocess (exception to the minimal-handler convention — the wire path IS what's under test):

- `bun run test:root -- src/tests/rbac-wire-e2e.test.ts` — gate matrix over a real MCP handshake + HTTP, plus audit-trail fidelity. Runs in the default root test command (CI).
- `RBAC_LIFECYCLE_E2E=1 bun run test:root -- src/tests/rbac-lifecycle-e2e.test.ts` — audit lifecycle (burst flush, SIGTERM drain, kill-switch, retention purge, boot-race, stdio). Env-gated, ~20s, multiple server boots; run on demand / pre-release. Skipped without the flag.

`src/tests/claude-routes-e2e.test.ts` runs the **real** Claude Code CLI on each claude default route (gateway, Foundry, Bedrock, Vertex) through the credential gate and `ClaudeAdapter.createSession`, against fake endpoints from `src/tests/fixtures/fake-claude-routes.ts`. It uses the CLI binary that `@anthropic-ai/claude-agent-sdk` installs for the platform, so CI runs it; it skips when that optional package is missing. `CLAUDE_ROUTES_E2E_BINARY=<path>` tests another binary, and `CLAUDE_ROUTES_E2E_LOG=1` prints every request the fake servers received, auth redacted:

```bash
CLAUDE_ROUTES_E2E_LOG=1 bun run test:root -- src/tests/claude-routes-e2e.test.ts
```

## Black-box E2E (bun run e2e)

`bun run e2e` starts the real API on a free port with a fresh SQLite database.
It runs deterministic HTTP and MCP scenarios with simulated agents. It does not use Docker or an LLM.
The runner discovers route, MCP tool and workflow node-type coverage from the running server.
It writes `./e2e-results.json` by default.

`bun run e2e --only storage-recovery` recovers an acknowledged write from a historical SQLite database and its WAL after an API crash.
`bun run e2e --engine postgres --only storage-recovery` also restores a live PostgreSQL backup into a fresh database.
It checks decryption with the saved key and verifies that the API releases its original connections.
Set `E2E_POSTGRES_URL` to a disposable PostgreSQL server with pgvector (CI runs 18; the API supports 16 or later). Put its matching `pg_dump` and `pg_restore` clients on `PATH`.
With `--engine postgres`, the runner migrates one template database (`e2e_tpl_*`) per run and clones it for each API boot. Boots that run `db-copy` get an empty database. The runner drops the template at the end of the run.

To verify a built API image, run `bash scripts/smoke-api-storage.sh <local-api-image>`.
It writes a task on each engine, replaces both API containers, and reads the tasks from their original volumes.

`bun run e2e --strict` is the CI contract: it fails when any route operation, MCP tool or
workflow node type the server exposes is neither covered nor excluded with a reason in
`scripts/e2e/coverage-manifest.json`, when an exclusion is stale or dead, or when a pinned
flow did not pass. Inference is mocked (`scripts/e2e/mocks/llm.ts`: OpenAI chat + Responses
+ embeddings, SystemOne) and the SUT boots with every capability on. Latency is recorded per
call; `bun run e2e:bench before.json after.json` diffs two runs, and `bun run e2e:bench --check`
checks the PostgreSQL commit budget (`scripts/e2e/bench-budget.json`). Operator guide:
[runbooks/e2e-blackbox.md](./runbooks/e2e-blackbox.md). Authoring guide:
[scripts/e2e/README.md](./scripts/e2e/README.md).

The runner discovers exported scenarios in `scripts/e2e/scenarios/*.ts` and sorts them by their explicit numeric `order`. New scenarios need a unique name and order; duplicate values or a scenario file with no valid export fail discovery. Use optional `groups` tags and `--group` to select related scenarios without editing the runner or workflow lists.

Every run also boots an in-process `@desplega.ai/slack-mock` before the API and starts the server with `NODE_ENV=test`,
so Bolt connects to the mock over Socket Mode (the socket-mode guard refuses `NODE_ENV=development`).
Scenarios drive that Slack workspace through `ctx.slack`. The harness disables heartbeat
checklists and boot triage so background tasks cannot consume a scenario's poll.
The Slack scenarios include `slack-mention`, `slack-follow-up`, `slack-failed-task`,
`slack-skipped-task-legacy`, `slack-skipped-task-v2`, `slack-relay-restart`, and `slack-task-output-citations`.
The citation and `-v2` skipped scenarios enable `SLACK_RENDER_V2`. The citation one checks MCP `store-progress` citations in the mock outcome card,
including fail-open completion for invalid and oversized batches. The other scenarios
cover a mention, a thread follow-up, a failed task outcome, a skipped task
(skip reaction only, including the `SLACK_REACTION_SKIPPED` override, no thread post, and
under v2 the tree row edited to the skip and its reason),
and exactly-once terminal relay delivery across an API-process restart. The restart
reuses the run's database, port, API key, secrets, agent-fs directory, and Slack mock.
`ctx.db` is a read-only SQLite handle on the SUT database for assertions only; seed every fixture through the API.

```bash
bun run e2e
bun run e2e --list
bun run e2e --only health,auth
bun run e2e --group visuals-v2
bun run e2e --only slack-mention
bun run e2e --only slack-relay-restart
bun run e2e --only slack-task-output-citations
bun run e2e --skip workflow-script-node
bun run e2e --json /tmp/e2e.json --summary-md /tmp/e2e.md
bun run e2e --min-route-coverage 4 --min-tool-coverage 3
bun run e2e --strict
bun run e2e --keep
```

### Harness legs (`--harness`)

A harness leg registers a worker agent, creates one task, and boots a real worker process for one provider.
The task runs in a workspace directory under the leg's temporary HOME, never in the repository checkout.
Defaults: claude `claude-sonnet-5`, codex `gpt-5.6-luna`, pi and opencode `openrouter/deepseek/deepseek-v4-flash`.
Override with `E2E_MODEL_<PROVIDER>`. Each leg needs its provider credential in the environment.

```bash
bun run e2e --only health --harness claude
bun run e2e --only health --harness claude,pi --harness-attempts 2
E2E_MODEL_CLAUDE=claude-haiku-4-5 bun run e2e --only health --harness claude
E2E_CLAUDE_TRANSPORT=cli E2E_MODEL_CLAUDE=claude-haiku-4-5 bun run e2e --only health --harness claude
E2E_CLAUDE_TRANSPORT=sdk E2E_MODEL_CLAUDE=claude-haiku-4-5 bun run e2e --only health --harness claude
```

The Claude leg checks the persisted `providerMeta.transport`, task output, and cost records.
`E2E_CLAUDE_TRANSPORT` defaults to `cli` and accepts `cli` or `sdk`. Workers outside this suite default to `sdk`.
Use `E2E_CLAUDE_BINARY` to select the same installed executable for both runs.
Set `E2E_WORKER_BINARY=/usr/local/bin/agent-swarm` to exercise a compiled worker inside its image.
Run both commands in the same worker image to compare Linux behavior.
Use the image's `tini` entrypoint, or `docker run --init`, so orphaned processes are reaped.

The opt-in SDK lifecycle suite exercises concurrent input, explicit compaction, and tool cancellation with an isolated home directory.
It requires an OAuth token and defaults to Haiku with bounded turns:

```bash
RUN_CLAUDE_SDK_LIFECYCLE=1 bun run test:root -- src/tests/claude-sdk-live-lifecycle.test.ts
```

When the runner is root and `gosu` exists (the nightly container job), the worker starts as `gosu worker env HOME=<temp HOME> ...`.
gosu resets HOME to `/home/worker`, which would hide the seeded auth.json and skills; file-based credentials such as the
chatgpt-mode codex auth.json then fail with `401 Missing bearer or basic authentication in header`.

`--harness-attempts N` runs a failed leg again, N attempts in total. Every attempt lands in the JSON
result with its duration, its cost, and the last 60 lines of the worker log on failure. After the task
turns terminal the leg polls `/api/session-costs` for up to 15 seconds (`E2E_COST_TIMEOUT_MS`) and records
the USD total, token counts, and `costSource`. A passing task with no cost row is reported as `no record`.
Log tails and error messages pass through `scripts/e2e/redact.ts` (exact credential values from the
environment plus common token shapes) before they enter the result file or the console.

### Nightly E2E workflow

`.github/workflows/nightly-e2e.yml` runs the contract scenarios once on plain Ubuntu, then one harness
leg per provider inside the `worker:slim` image, plus a separate Claude SDK leg.
Both Claude legs use Haiku, the same image, and the dedicated OAuth secret.
Each leg asserts the selected transport from the completed task and requires persisted cost records.
The container uses `--init` to reap child processes.
The CLI leg keeps the historical `claude` label. The SDK leg uses `claude-sdk` in artifacts, failures, and cost trends.
A missing SDK result fails the report independently of the CLI result.
A `report` job merges every result file with
`scripts/e2e/nightly-report.ts` into one step summary and the `nightly-e2e-report` artifact. The report
lists cost per leg, the cost trend over earlier runs, warnings (retries, missing cost rows, an expiring
Codex OAuth blob), and the worker log tail of every failed attempt. While the nightly fails, one sticky
issue (body starts with `<!-- nightly-e2e -->`) stays open; the first green run closes it. The issue body
omits the log tails, and the uploaded log files are redacted copies, because both are public.

Rebuild a report locally from downloaded artifacts:

```bash
gh run download <run-id> -p 'nightly-e2e-*' -D /tmp/nightly/results
bun scripts/e2e/nightly-report.ts --results /tmp/nightly/results --out /tmp/nightly/summary.md --json /tmp/nightly/report.json
```

Use repeatable `--sut-env KEY=VALUE` flags to override environment variables for the spawned API server.
Use `--visuals <dir>` to retain the Slack journal and write its `manifest.json` file.
Render the journal with `bun run e2e:visuals <dir>`.

Run both Slack rendering profiles locally:

```bash
env -u ANTHROPIC_API_KEY bun run e2e --only slack-mention,slack-follow-up,slack-failed-task --visuals /tmp/vis/legacy
env -u ANTHROPIC_API_KEY bun run e2e --only slack-mention,slack-follow-up,slack-failed-task --sut-env SLACK_RENDER_V2=true --visuals /tmp/vis/v2
```

Then render both profiles:

```bash
bun run e2e:visuals /tmp/vis/legacy && bun run e2e:visuals /tmp/vis/v2
```

The renderer writes `frames/<scenario>/<label>/final-thread.png` for each thread a scenario marked with `ctx.markThread(label, channel, ts)`.
Mark the `ts` of the thread root. A label matches `^[a-z0-9-]+$`, and any other label throws.
Pick the group by renderer. `visuals-v2` runs with `SLACK_RENDER_V2=true` and is the usual choice. Use `visuals-legacy` for a change in the legacy renderer, and both groups when both renderers change.

A PR that changes what users see in Slack attaches a frame pair in `## Before / after`:

- A flag: mark one thread per state in one scenario (`slack-reply-footer-toggle` marks `footer-off` and `footer-on`).
- A changed rendering: run the scenario on `main` and on the branch.
- A new scenario or new marks: `main` cannot render them. Copy the scenario file into a `main` worktree for the before frame, or show the after frame alone when the output itself is new.

The renderer needs Chrome. Set `SLACK_MOCK_CHROME=<path>` when it does not find one. In a swarm worker container Chrome starts only with `--no-sandbox`, so point `SLACK_MOCK_CHROME` at a wrapper script that adds the flag.

A Chat SDK Slack scenario runs on its own HTTP-mode mock. With `--visuals`, that mock writes `slack-http-journal-<scenario>-<n>.jsonl` next to `slack-journal.jsonl`. The runner names the file (`ctx.slackJournal()`), and `flip.ctx.markThread` records which journal holds the thread. `channel.png` always shows the Socket Mode workspace of the run.

Use `--harness claude,codex,pi,opencode,dsh,cursor,amp,grok,fx,acp` to add real worker legs after the contract layer.
Claude needs `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`.
Codex needs `CODEX_OAUTH` or `OPENAI_API_KEY`. Pi needs `OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY`.
Opencode needs `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY`.
Override models with `E2E_MODEL_CLAUDE`, `E2E_MODEL_CODEX`, `E2E_MODEL_PI`, `E2E_MODEL_OPENCODE`, `E2E_MODEL_DSH`, `E2E_MODEL_CURSOR`, `E2E_MODEL_AMP`, `E2E_MODEL_GROK`, or `E2E_MODEL_FX`.
Cursor needs `CURSOR_API_KEY` and defaults to `gpt-5.4-nano`, the cheapest model `Cursor.models.list()` offers.
Amp needs `AMP_API_KEY` and a preinstalled `amp` executable (`AMP_BINARY`), and defaults to the `low` mode.
Grok needs `XAI_API_KEY` and a preinstalled `grok` executable (`GROK_BINARY`), and defaults to `grok-4.3`, xAI's cheapest model. `E2E_MODEL_GROK=openrouter/deepseek/deepseek-v4.1-flash` runs it on `OPENROUTER_API_KEY` instead. `GROK_BUILD_API_KEY` with `E2E_MODEL_GROK=composer-2.5` runs it on a Grok Build plan, with no `grok` executable.
Fx needs a preinstalled `fx` executable (worker-full ships the pinned release) and defaults to `openrouter/openai/gpt-5-mini` on `OPENROUTER_API_KEY`. A bare `E2E_MODEL_FX=gpt-5-mini` needs `OPENAI_API_KEY`, and `vercel/<vendor>/<id>` needs `AI_GATEWAY_API_KEY`. Run `bun run e2e --only health --harness fx`.
Acp runs `HARNESS_PROVIDER=acp` with `ACP_TARGET=opencode`, needs a preinstalled `opencode` executable plus the opencode credentials, defaults to `openrouter/deepseek/deepseek-v4-flash`, and requires a cost record with input and output tokens. The nightly workflow has no acp leg.
Dsh defaults to `openrouter/deepseek/deepseek-v4.1-flash` and needs `OPENROUTER_API_KEY`.
Provision `npm install --global @deepseek-ai/dsh@0.4.0-alpha.3` first, then run
`DSH_BINARY=$(command -v dsh) bun run e2e --only health --harness dsh`.
A native `E2E_MODEL_DSH=deepseek-flash` override instead requires `DEEPSEEK_API_KEY`.
The nightly dsh leg installs that pin explicitly because its slim image omits dsh.
Amp defaults to its cheapest mode, `low`, and needs `AMP_API_KEY` plus an `amp` executable
(`AMP_BINARY=$(command -v amp) bun run e2e --only health --harness amp`). Each run creates one
thread on ampcode.com and costs about a cent. The nightly workflow has no amp leg.
Create a Codex blob with `bun scripts/e2e/codex-oauth-blob.ts /path/to/.codex/auth.json | gh secret set E2E_CODEX_OAUTH`.
Use a dedicated Codex login for that blob. CI refresh rotates the token and can break a main login.
The CLI rotates the refresh token on every refresh, so the blob alone survives one refresh, about ten days after issue.
The nightly carries the rotated auth.json between main runs in the Actions cache (`E2E_CODEX_AUTH_STATE`, sealed under the secret), so reseed only when the chain breaks.
Set `E2E_HARNESS_TIMEOUT_MS` to change the five-minute harness timeout.

The same command runs locally, in GitHub Actions, and inside a swarm worker container.
Coverage only includes traffic sent through the runner's recording client.
Worker traffic from harness legs does not increase the MVP coverage numbers.

## UI E2E (bun run e2e:ui)

`bun run e2e:ui` drives the dashboard in headless Chromium with Playwright (`packages/ui-e2e`).
It builds `apps/ui` once with no deployment config, serves `apps/ui/dist` from a static server on a free port,
and boots one fresh API per Playwright worker (`scripts/e2e/sut.ts` through `packages/ui-e2e/boot/sut.ts`).
Each API runs with `SWARM_DEV_MODE=true`, so the dashboard's version gates open (sessions v2 needs a newer API than `package.json`).
Each API gets a temp SQLite file and the seed from `packages/ui-e2e/boot/seed.ts`:
three agents, nine tasks across every status (one running task is only for `codex-logs.spec.ts`), session logs, a cost row, two pages, one memory, the `e2e-user` identity,
and one grouped session chain that `e2e-user` shares with a second user, `e2e-teammate`.
The browser context starts with the connection, the identity, a dismissed feedback dialog, and the sessions v2 guide turned off in `localStorage`, so no dialog blocks the dashboard.
Specs live in `packages/ui-e2e/specs/`: a route smoke over every sidebar route (`smoke.spec.ts` + `routes.ts`), three flows (`tasks`, `configuration`, `pages`), and `sessions-v2.spec.ts` (desktop tests on the `chromium` project, the phone test on `mobile-iphone`).
Every test fails on a browser console error or an `/api` response with status 400 or higher.

Requirements: Node 22 or newer on `PATH` (Playwright runs under Node) and the Chromium build for the pinned `@playwright/test`
(`cd packages/ui-e2e && npx playwright install chromium`, once per machine).

```bash
bun run e2e:ui                                   # build the UI, then run everything
bun run e2e:ui -- --no-build                     # reuse apps/ui/dist
bun run e2e:ui -- --grep @smoke                  # the route smoke only
bun run e2e:ui -- --grep "smoke /tasks @smoke$"  # one route (the tag is part of the grep text)
bun run e2e:ui -- --headed specs/pages.spec.ts   # watch one spec
bun run e2e:ui -- --ui                           # Playwright UI mode
bun run e2e:ui -- --no-build --repeat-each=3 specs/tasks.spec.ts
E2E_DEBUG=1 bun run e2e:ui -- --no-build         # print the worker API port and every /api response
E2E_KEEP=1 bun run e2e:ui -- --no-build          # keep /tmp/e2e-*.sqlite, its log, and <db>.seed.json
bun run e2e:ui:tsc                               # typecheck the package (Node and Bun halves)
```

Reports: `packages/ui-e2e/playwright-report/index.html` (open it with `cd packages/ui-e2e && npx playwright show-report`),
per-test screenshots and traces under `packages/ui-e2e/test-results/`, and `packages/ui-e2e/test-results/summary.json`
(the file CI turns into the PR comment).

### Remote mode

Set `E2E_API_URL` and `E2E_API_KEY` to skip the per-worker boot and target a running API.
The static UI build still serves the dashboard unless `E2E_UI_URL` points at a deployed one.

| Variable | Effect |
|---|---|
| `E2E_API_URL` | Target API. Production hosts (`api.desplega.agent-swarm.dev`, `cloud.agent-swarm.dev`) are refused before anything starts. |
| `E2E_API_KEY` | Bearer for that API. Required with `E2E_API_URL`. |
| `E2E_UI_URL` | Deployed dashboard to drive instead of the static build. Its origin must be on the API's `APP_URL` for the page preview iframe. |
| `E2E_REMOTE_SEED=1` | Run the seed once against the remote API (idempotent, every name `e2e-` prefixed). Without it, seeded specs and id routes are skipped. |
| `E2E_COMB_AGENT_FS_URL` | Local mode only: agent-fs 0.15.0+ server URL that turns on the Comb flow in `specs/comb.spec.ts`. The flow is skipped without it. |
| `E2E_DEBUG=1` | Log the worker API and every `/api` response. |
| `E2E_KEEP=1` | Local mode only: keep the DB, the log, and the seed manifest. |

Specs tagged `@local` (`specs/comb.spec.ts`) run only in local mode. They are for assertions on escape-hatch state such as stalled tasks.

```bash
PORT=3999 DATABASE_PATH=/tmp/e2e-remote.sqlite AGENT_SWARM_API_KEY=remotekey NODE_ENV=test \
  GITHUB_DISABLE=true LINEAR_DISABLE=true JIRA_DISABLE=true SLACK_DISABLE=true bun run src/http.ts &
E2E_API_URL=http://127.0.0.1:3999 E2E_API_KEY=remotekey E2E_REMOTE_SEED=1 bun run e2e:ui
```

### Adding a route or a spec

- Route smoke: add `{ path, name, needs? }` to `packages/ui-e2e/specs/routes.ts`. `needs` picks the seeded id (`agent`, `task`, `page`). Use `skip: "<reason>"` when no seed entity exists yet, so the gap stays visible in the report.
- Flow spec: import `test` and `expect` from `../fixtures`. Fixtures: `page` (dashboard with connection and identity), `seed` (the manifest, `null` in an unseeded remote run, so guard with `test.skip(!seed, ...)`), `api` (bearer fetch), `swarm` (`apiUrl`, `apiKey`), `clean.assertClean()`.
- Selectors: roles and text (`getByRole`, `getByText`). The tasks, pages, and settings pages carry no `data-testid`.
- Seed data: extend `packages/ui-e2e/boot/seed.ts` and the `SeedManifest` type in `boot/manifest.ts`. Keep every name `e2e-` prefixed and every step idempotent.

Package layout, the boot handshake, and the fixture contract: `packages/ui-e2e/README.md`.

### CI

Merge Gate runs the suite in eight duration-balanced shards (`.github/workflows/ui-e2e-shards.yml`, weights in `packages/ui-e2e/shard-weights.json`) on pull requests and merge groups that touch the UI, the API, or the package, and needs it: it is a required check.
Specs never rerun (`retries: 0`): a spec that fails once fails its shard, and its trace is kept (`trace: "retain-on-failure"`). The shard planner packs whole spec files, so keep any one file under about an eighth of the suite's test time; `overflow-<viewport>.spec.ts` is split per viewport for that reason.
Each shard records dashboard line coverage (`UI_E2E_COVERAGE=1`: a sourcemapped build plus V8 JS coverage per test, written as `packages/ui-e2e/coverage/lcov.info`).
`.github/workflows/ui-e2e-report.yml` merges the shard reports into the `ui-e2e-html-report` artifact, merges the coverage, and upserts one sticky PR comment (`<!-- ui-e2e -->`) with per-spec results and the coverage line. Merge Gate does not need the report job.
`.github/workflows/ui-e2e.yml` is the nightly and manual entry to the same two workflows.
Screenshot links in the comment need the `E2E_AGENT_FS_*` repository secrets. Without them the comment carries the text table only.

### Tracker ingest and artifacts

After a run, `.github/workflows/ui-e2e-report.yml` uploads artifacts to agent-fs and posts one payload per shard to the UI E2E tracker. With coverage, the payloads are v2 (`suite: "ui"`) and the first carries the `coverage` block (total and per-file lines).

Screenshots, traces, and each shard's `summary.json` go to agent-fs under `e2e/desplega-ai__agent-swarm/<pr-N|main>/<sha>/<shard>/`. The publish step writes `artifacts.json` (agent-fs paths, kinds, spec ids, sizes) and `images.json` (7-day signed URLs for the comment, failures first, capped at 24).

The ingest step reads every shard's `summary.json` and `artifacts.json`. It builds one v1 payload per shard, writes each to disk, then posts it to `UI_E2E_INGEST_URL`.

Run the three reporter scripts by hand against a copied `all-results` directory. Add `--dry-run` where the script supports it. Each script only writes local files then. It never calls agent-fs or the tracker.

```bash
# 1. Plan the agent-fs upload. Writes artifacts.json and images.json, no network calls.
node --experimental-strip-types packages/ui-e2e/reporter/publish-artifacts.ts \
  --results /tmp/ui-e2e-p2/all-results \
  --prefix "e2e/desplega-ai__agent-swarm/pr-9999/$(git rev-parse HEAD)" \
  --artifacts-out /tmp/ui-e2e-p2/artifacts.json \
  --images-out /tmp/ui-e2e-p2/images.json \
  --dry-run

# 2. Build the tracker payloads. Writes ingest-payloads/, does not POST.
GITHUB_REPOSITORY=desplega-ai/agent-swarm UI_E2E_TRIGGER=pr UI_E2E_PR_NUMBER=9999 \
UI_E2E_SHA=$(git rev-parse HEAD) UI_E2E_REF=ui-e2e-p2 \
  node --experimental-strip-types packages/ui-e2e/reporter/ingest.ts \
  --summaries /tmp/ui-e2e-p2/all-results \
  --artifacts /tmp/ui-e2e-p2/artifacts.json \
  --out /tmp/ui-e2e-p2/ingest-payloads \
  --dry-run

# 3. Render the PR comment. Always local. The script has no --dry-run flag.
node --experimental-strip-types packages/ui-e2e/reporter/comment.ts \
  --summaries /tmp/ui-e2e-p2/all-results \
  --images /tmp/ui-e2e-p2/images.json \
  --run-url https://github.com/desplega-ai/agent-swarm/actions/runs/0 \
  --report-artifact ui-e2e-html-report \
  --out /tmp/ui-e2e-p2/comment.md
```

In CI the working directory is `packages/ui-e2e`. The same three steps land there: `artifacts.json`, `images.json`, and `ingest-payloads/shard-<n>.json`. The `ui-e2e-ingest-payloads` artifact carries `ingest-payloads/` and `artifacts.json` for review.

| Variable | Read by | Meaning |
|---|---|---|
| `UI_E2E_INGEST_URL` | `ingest.ts` | Tracker endpoint. Missing it skips the POST. |
| `UI_E2E_INGEST_BEARER` | `ingest.ts` | Bearer for the endpoint. Missing it skips the POST. |
| `UI_E2E_TRIGGER` | `ingest.ts` | One of `pr`, `main`, `nightly`, `manual`. |
| `UI_E2E_SHA` | `ingest.ts` | 7 to 40 lowercase hex characters. |
| `UI_E2E_REF` | `ingest.ts` | Git ref for the run. |
| `UI_E2E_PR_NUMBER` | `ingest.ts` | PR number. Set when the trigger is `pr`, or resolved for `manual` when an open PR exists for the ref. |
| `GITHUB_REPOSITORY` | `ingest.ts` | `owner/repo`, exactly one slash. |
| `AGENT_FS_API_URL` | `publish-artifacts.ts` | agent-fs API base URL. |
| `AGENT_FS_API_KEY` | `publish-artifacts.ts` | agent-fs API key. |
| `AGENT_FS_DEFAULT_ORG_ID` | `publish-artifacts.ts` | Org id for the upload. |
| `AGENT_FS_DEFAULT_DRIVE_ID` | `publish-artifacts.ts` | Drive id for the upload. |

Posture: `ingest.ts` skips the POST and exits 0 when `UI_E2E_INGEST_URL` or `UI_E2E_INGEST_BEARER` is absent. It fails the step when both are set and the endpoint answers anything but `200 { ok: true }`. `publish-artifacts.ts` follows the same rule for the four `AGENT_FS_*` variables. It throws instead of skipping when every upload fails.

The workflow maps its trigger to the tracker's trigger field:

| GitHub event | Tracker trigger |
|---|---|
| `pull_request` | `pr` |
| `push` to `main` | `main` |
| `workflow_dispatch` on `main` (the nightly run an external scheduler dispatches) | `nightly` |
| `workflow_dispatch` on any other ref | `manual`. The open PR for the branch is resolved, if one exists. |

Local install of the tracker: the template lives at `desplega-ai/agent-work`, `workflows/ui-e2e-tracker/`. Follow its README for the install steps. Boot a local API with `MCP_BASE_URL` on its own port, since the scripts runtime calls back through that variable. `--no-env-file` stops a repo `.env` from overriding `PORT`.

```bash
PORT=3998 MCP_BASE_URL=http://127.0.0.1:3998 DATABASE_PATH=/tmp/ui-e2e-p2/tracker.sqlite \
  AGENT_SWARM_API_KEY=localkey API_KEY=localkey GITHUB_DISABLE=true LINEAR_DISABLE=true \
  JIRA_DISABLE=true SLACK_DISABLE=true HEARTBEAT_DISABLE=true DESPLEGA_TELEMETRY_ENV=test \
  bun --no-env-file run src/http.ts
```

Once the endpoint exists, it answers `401` to a POST without the bearer and `200 { ok: true }` with it.

## E2E with Docker

Use the [local Docker E2E procedure](./runbooks/local-e2e.md) — it owns the full flow (start API, build image, start lead + worker, create tasks, verify registration, check session logs, cleanup). Use this procedure for the following checks.

- You changed code in `src/commands/runner.ts`, `src/providers/`, task-lifecycle paths, or `docker-entrypoint.sh`.
- You need to verify log isolation between sequential tasks on the same agent.
- You want a visual round-trip through the dashboard.

Gotchas the skill covers but worth calling out here:

- **Check `.env` for `PORT`** before spawning anything — `lsof -i :3013` to verify. Worktrees can have different ports.
- **`.env.docker-lead`** has a lead-specific `AGENT_ID` and no `OPENROUTER_API_KEY`. `AGENT_ROLE=lead` must be passed via `docker run -e`, not the env file.
- **Keep test tasks trivial** ("Say hi"). E2E is a smoke test, not a workload test.
- **Task cancellation caveat**: direct DB updates bypass hook-based cancellation. Use the MCP `cancel-task` tool, or `docker restart <container>` to force-stop the inner Claude process.

### Minimal smoke-test (when the skill is overkill)

If you only need to verify the API boots and workers register — no tasks, no UI:

```bash
# 1. Clean DB + start API
rm -f agent-swarm-db.sqlite agent-swarm-db.sqlite-wal agent-swarm-db.sqlite-shm
DESPLEGA_TELEMETRY_ENV=test bun run start:http &

# 2. Build worker image (slim is faster and sufficient for smoke tests;
#    use `bun run docker:build:worker` + :latest when the test needs
#    playwright/agent-browser, postgres/redis, or glab)
bun run docker:build:worker:slim

# 3. Start lead + worker (use branch-specific names to avoid worktree collisions)
SUFFIX=$(git branch --show-current | tr '/' '-')
docker run --rm -d --name e2e-lead-$SUFFIX --env-file .env.docker-lead \
  -e AGENT_ROLE=lead -e MAX_CONCURRENT_TASKS=1 -p 3201:3000 agent-swarm-worker:slim
docker run --rm -d --name e2e-worker-$SUFFIX --env-file .env.docker \
  -e MAX_CONCURRENT_TASKS=1 -p 3203:3000 agent-swarm-worker:slim

# 4. Verify registration (wait ~15s first)
curl -s -H "Authorization: Bearer 123123" http://localhost:3013/api/agents \
  | jq '.agents[] | {name, isLead, status}'

# 5. Cleanup
docker stop e2e-lead-$SUFFIX e2e-worker-$SUFFIX
kill $(lsof -ti :3013)
```

## Docker entrypoint changes

`bash -n` is not sufficient validation for `docker-entrypoint.sh`. Run a full round-trip:

1. **Verify HTTP methods/paths** in entrypoint `curl` calls against route defs in `src/http/`. Common gotcha: config API is `PUT /api/config`, not `POST`.
2. **Test idempotency**: second boot with same `AGENT_ID` should skip re-registration (check via `GET /api/agents`).
3. **Test failure mode — two different contracts**:
   - *Optional external dependencies* (integrations, setup-script fetch, etc.) are best-effort: stop the dependency, boot the container, verify it continues via `|| true` guards rather than crashing.
   - *The control-plane API itself* is not best-effort. `wait_for_api_ready` in `docker-entrypoint.sh` delegates to the standalone Bun step `src/commands/entrypoint-api-readiness.ts`, which polls `${MCP_URL}/health` once per second before any provider-specific setup runs. Each request and response body has a three-second cap, shortened to the remaining overall deadline. Point `MCP_BASE_URL` at an unreachable host, set a short `WORKER_API_READY_TIMEOUT_SECONDS` (e.g. `5`), boot the container, and verify it exits non-zero with the stable `[entrypoint] FATAL: API readiness timed out after Ns waiting for <url>; exiting.` line — never a silent `|| true` continuation. See `src/tests/entrypoint-api-readiness.test.ts` for shell-shim and Bun-helper regression coverage (immediate success, transient-then-success, unreachable/timeout, invalid timeout values, trailing-slash normalization, redirects, stalled bodies, no leaked secrets).
4. **MCP config is a typed step**: `configure_mcp_config` in `docker-entrypoint.sh` pipes `API_KEY` on stdin and passes the resolved `MCP_URL` as an argument (it is shell-local, never exported) to the standalone Bun step `src/commands/entrypoint-mcp-config.ts`, which writes `/workspace/.mcp.json` (swarm server, plus agentmail when configured — never resolved credentials) and merges the installed servers' `mcp__<name>__*` patterns into `~/.claude/settings.json`. An unreachable API keeps boot moving; a malformed `settings.json` aborts it. `src/tests/entrypoint-mcp-config.test.ts` covers injected environment/fetch/file IO and the real Bash shim.
5. **Worker token exchange**: with `WORKER_TOKEN_EXCHANGE=true`, `exchange_worker_token` runs right after the readiness gate. It pipes the shared key on stdin to `src/commands/entrypoint-worker-token.ts`, exports the token as `API_KEY`, and starts the entrypoint again without the shared key. Boot a lead and a worker with the switch on, restart them, and check as the worker user that the shared key is not in `env`, `/proc/*/environ`, `/proc/*/cmdline`, `/workspace` or the home. A wrong key must stop the container with `[entrypoint] FATAL: WORKER_TOKEN_EXCHANGE is on`. `src/tests/entrypoint-worker-token.test.ts` covers the helper and the real Bash block.
6. **Test lead and worker paths separately**:
   - Lead: `--env-file .env.docker-lead -e AGENT_ROLE=lead`
   - Worker: `--env-file .env.docker`
7. **Grep boot logs**: `docker logs <name> 2>&1 | grep -i "<feature>"` to confirm the codepath ran.
8. **Verify persisted state**: `GET /api/config?includeSecrets=true` should show anything the entrypoint wrote to config.

## MCP tool testing over HTTP

MCP tools over Streamable HTTP require a session handshake before any tool call. Skipping it returns a session error.

### Handshake sequence

```bash
SESSION_ID=$(uuidgen)
AGENT_ID=$(uuidgen)   # must be a valid UUID — not an arbitrary string

# 1. Initialize
curl -sN -X POST http://localhost:3013/mcp \
  -H "Authorization: Bearer 123123" \
  -H "X-Agent-ID: $AGENT_ID" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","clientInfo":{"name":"curl","version":"1"},"capabilities":{}}}' \
  -D -   # dump headers — grab mcp-session-id from the response

# 2. Notify initialized (no response expected)
curl -s -X POST http://localhost:3013/mcp \
  -H "Authorization: Bearer 123123" \
  -H "X-Agent-ID: $AGENT_ID" \
  -H "mcp-session-id: <session-id-from-step-1>" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

# 3. Call a tool
curl -sN -X POST http://localhost:3013/mcp \
  -H "Authorization: Bearer 123123" \
  -H "X-Agent-ID: $AGENT_ID" \
  -H "mcp-session-id: <session-id>" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"<tool>","arguments":{}}}'
```

Required headers on every call:

- `Authorization: Bearer <API_KEY>`
- `X-Agent-ID: <uuid>` — validated as UUID; arbitrary strings rejected
- `Accept: application/json, text/event-stream` — **both** values required
- `mcp-session-id: <id>` — after step 1

## Dashboard UI

Defaults: UI on `APP_URL` (port 5274), API proxy on `http://localhost:3013`. Set
`VITE_PROXY_TARGET` to use another development API. See `apps/ui/README.md` for fixed deployments.

```bash
DESPLEGA_TELEMETRY_ENV=test bun run start:http &   # API for QA, port 3013
cd apps/ui && bun run dev   # port 5274
cd apps/ui && bun run dev --port 5275   # if 5274 is taken
```

Automated browser coverage lives in [UI E2E (bun run e2e:ui)](#ui-e2e-bun-run-e2eui).

### When you need to verify a UI change

Use the `agent-browser` skill (never `qa-use` unless explicitly asked). Default for interaction evidence: record with `--cursor`, use `--human` for pointer actions (`click`, `mouse move`, `drag`), and deliver the 1.5x video. Use `--seed` on movement to make a take reproducible. Keep the 1x original only if a reviewer asks for it:

```bash
agent-browser skills get core                 # version-matched usage guide, once per session
agent-browser open http://localhost:5274/tasks
agent-browser doctor                         # check ffmpeg and recording codecs
agent-browser record start /tmp/ui-tasks.mp4 --cursor
agent-browser snapshot                        # accessibility tree with @eN refs
agent-browser mouse move 600 400 --human --seed 42 --duration 1400
agent-browser click @e12 --human              # act on refs from the snapshot
# Re-snapshot after state changes; use --human on drag actions too.
agent-browser record stop                     # save before closing the browser
agent-browser screenshot /tmp/ui-tasks.png
agent-browser close
ffmpeg -y -i /tmp/ui-tasks.mp4 -filter:v "setpts=PTS/1.5,fps=30" -an \
  -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p /tmp/ui-tasks-1.5x.mp4
ffmpeg -i /tmp/ui-tasks-1.5x.mp4 2>&1 | grep Duration
```

`record start` has no speed or human flag; speed-up happens afterward. Keep `fps=30` to preserve steady 30 fps output rather than uneven frame drops at an inferred rate. `-an` disables audio because recordings have no audio track. The worker ships `ffmpeg` only, so duration checks use it rather than `ffprobe`.

Keep the originals on agent-fs under the same QA path. In a PR body or review comment, embed images and mp4s as GitHub user attachments: they never expire, and GitHub plays an mp4 inline. A presigned agent-fs URL downloads instead and dies after 7 days.

```bash
agent-fs write qa/agent-swarm/$(date +%F)-<topic>/ui-tasks.png --file /tmp/ui-tasks.png -m "<what it shows>"
agent-fs write qa/agent-swarm/$(date +%F)-<topic>/ui-tasks-1.5x.mp4 --file /tmp/ui-tasks-1.5x.mp4 -m "<flow it demonstrates>"
# Upload /tmp/ui-tasks.png and /tmp/ui-tasks-1.5x.mp4 with the github-attach skill (or the github-attach swarm script)
# -> https://github.com/user-attachments/assets/<uuid>
```

`agent-fs write --file` (or piped stdin) is the binary-safe path (CLI >= 0.7.1). `--content` is text-only and mangles PNGs.

| Content | Use |
|---|---|
| Image or GIF | GitHub user attachment. Fallback only when the token is a GitHub App token: `agent-fs signed-url <path> --inline --json` (expires in 7 days) |
| Video (mp4) | GitHub user attachment on its own line, else an `agent-fs share-create` link. Never a presigned link |
| Doc (plan, research, report) | The live app link `${AGENT_FS_LIVE_URL}/file/~/<org>/<drive>/<path>`, under `## Swarm provenance`. `agent-fs share-create <path> --expires-in 604800` only when the requester asks for one or a reader has no agent-fs login |
| `live.agent-fs.dev` links, swarm task links | Only under `## Swarm provenance` |

**PR requirement**: any PR touching `apps/ui/` or `apps/templates-ui/` must fill `## Before / after`. For a visible change, use `agent-browser` screenshots of the change running locally: a before (main) and after table of `![caption](<attachment-url>)`. A new or changed interaction or flow (navigation, form, modal, drag, animation, or multi-step flow) also needs a recording, as an attachment mp4 on its own line. One more instance of an existing control is not a changed interaction. A new configuration-catalog entry that reuses an existing control `kind` shows its key and default as a table, not a screenshot. When nothing visible changes (a type-only refactor, a test fix), write `No visible change: <reason>` and capture no media. The PR Body check requires the section for those paths; the media itself is a reviewer convention.

### Port-conflict resolution

```bash
lsof -i :5274          # what's on the UI port
lsof -i :3013          # what's on the API port
```

If another worktree holds the port, stop it or pick alternates. Update `APP_URL` and
`VITE_PROXY_TARGET` accordingly.

## Port-conflict resolution

Worktrees frequently race for ports. Standard resolution:

1. **API port (`PORT` in `.env`, default 3013)**: `lsof -i :3013`. If occupied, pick an alternate and update:
   - `PORT` in `.env`
   - `MCP_BASE_URL` in `.env` (match the new port)
   - `MCP_BASE_URL` in `.env.docker` and `.env.docker-lead` (use `http://host.docker.internal:<new-port>`)
2. **UI port (`APP_URL`, default 5274)**: `lsof -i :5274`, restart dev server with `--port <alt>`, update `APP_URL` in `.env` if UI is reachable from outside.
3. **Docker mapped ports (3201 lead, 3203 worker)**: if another worktree's containers are up, use unique `-p <host>:3000` values and branch-specific `--name` suffixes (see [local Docker E2E](./runbooks/local-e2e.md)).

Always verify via `curl` before proceeding — mismatched `MCP_BASE_URL` between API and Docker env files is the #1 silent E2E failure.
