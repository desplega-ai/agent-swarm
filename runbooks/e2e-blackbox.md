# Black-box E2E: the reliability contract

`bun run e2e --strict` is the proof that the swarm works when all you hold is the API, the
keys and the database file. It boots the real server, mocks every external edge, drives the
whole surface over HTTP and MCP, and fails when anything the server exposes went untested.

This runbook is for operators and reviewers. Authors read
[scripts/e2e/README.md](../scripts/e2e/README.md).

## What a strict run guarantees

| Surface | Universe | Covered when | Gate |
|---|---|---|---|
| Route operations | every `METHOD /template` in `GET /openapi.json` | a recorded request matched the template | uncovered and not excluded → fail |
| MCP tools | `tools/list` for a worker registered before any scenario, every capability on | a scenario called the tool over `/mcp` | uncovered and not excluded → fail |
| Workflow node types | `GET /api/executor-types` | a run executed the node (`workflow_run_steps.nodeType`) | uncovered and not excluded → fail |
| Engine states | `stateSurfaces` in `coverage-manifest.json`: task, workflow run, workflow step and script run statuses, script step types, scopes, fs modes, executors | the suite left at least one row in that state (read from the database after the run) | a declared value never produced, or a database value the universe does not list → fail |
| Flows | `flows` in `coverage-manifest.json` | every named scenario ran and passed (`flaky` counts as passed, a quarantined failure does not block), and every scenario belongs to a flow | missing, failing or orphan → fail |
| Quarantine | `scripts/e2e/quarantine.json` | | an expired, unknown or duplicate entry → fail |
| Manifest hygiene | the manifest itself | | stale (excluded but covered) or dead (matches nothing) → fail |

Exclusions live in `scripts/e2e/coverage-manifest.json` with a reason each. Adding one is a
review decision: the reason must be verifiable ("provider webhook, needs a Basic auth secret
the mock cannot issue"), never "flaky" or "later".

## Mocked edges

| Edge | Mock | SUT configuration |
|---|---|---|
| Chat completions, structured output (`workflow-llm`, `raw-llm`, memory rater, session summaries) | `scripts/e2e/mocks/llm.ts`, OpenAI chat + Responses API | `OPENROUTER_BASE_URL`, `OPENROUTER_API_KEY` |
| Embeddings (memory, script search) | same mock, deterministic vectors | `EMBEDDING_API_BASE_URL`, `EMBEDDING_API_KEY` |
| SystemOne decisions | same mock, `/v1/systemone` | global config `LAYA_URL`, `LAYA_API_KEY`, node `provider: "laya"` |
| Cloudflare Clairic extraction | same mock, `/client/v4/accounts/<id>/ai/run/@cf/cloudflare/clairic`, with the Workers AI response envelope | deployment env `CLOUDFLARE_API_BASE_URL`, global config `CLOUDFLARE_ACCOUNT_ID`, secret `CLOUDFLARE_API_TOKEN` |
| Slack | `@desplega.ai/slack-mock` over Socket Mode | `SLACK_*` from the mock |
| Chat SDK Slack | A second `@desplega.ai/slack-mock` in HTTP delivery mode (signed requests), bound by `slack-chat-sdk-*` | built-in Slack off, `CHAT_SDK_ADAPTERS.slack`, `CHAT_SDK_API_URL_OVERRIDES.slack` |
| Chat SDK Telegram | Loopback Telegram API in `platform-chat-sdk` | `CHAT_SDK_ENABLED=true`, `CHAT_SDK_API_URL_OVERRIDES`, and fake adapter credentials |
| GitHub, GitLab, Linear, Jira, AgentMail, Kapso | none, disabled | `*_DISABLE=true` |
| Harness workers | none in the contract run; `--harness` legs spawn real workers with real credentials | |

Two scenarios touch the network on purpose and accept every documented outcome, so an
offline run still passes: `platformb-models` forces a models.dev catalog refresh, and
`knowledge-skills` exercises only the validation paths of remote skill installs. Everything
else is hermetic.

`CLOUDFLARE_API_BASE_URL` works only with `NODE_ENV=test` and a loopback HTTP origin.
The config API and MCP tools reject this reserved key.
Production uses `https://api.cloudflare.com`.

Every request the mocks receive is journaled. Scenarios assert on the journal
(`ctx.llm.requests`, `ctx.slack.apiCalls(...)`) so a silent "the server never called the
model" is a failure, not a pass.

## Running

```bash
bun run e2e --strict                               # the whole contract in one process
bun run e2e --shard 1/24 --json shard-1.json       # one CI shard (bands fixed by order)
bun scripts/e2e/merge.ts --strict shard-*.json     # what the "E2E Contract" job runs on the shards
bun run e2e                                        # same scenarios, report only, no gate
bun run e2e --only <name>,<name>                   # a subset while debugging
bun run e2e --strict --json out.json --summary-md out.md
bun run e2e --keep                                 # keep db, logs, temp dirs (paths printed as KEEP ...)
bun run e2e --coverage                             # plus lcov per API process in ./e2e-coverage/
bun scripts/e2e/diff-coverage.ts                   # the PR comment: changed API lines no scenario runs
```

Wall clock for the full suite is a few minutes on a laptop. The Slack scenarios dominate.
The runner boots the API with a 1 s Slack watcher tick (`SLACK_TASK_WATCHER_INTERVAL_MS=1000`)
instead of the 10 s server default; `--sut-env SLACK_TASK_WATCHER_INTERVAL_MS=10000` runs
the suite at production cadence, and the Slack absence windows widen with it.

## Reading a failure

1. The console prints `FAIL <scenario>: <message>` per scenario, then the last 40 lines of the
   API log, then the coverage lines, then one `Strict coverage gate failed: ...` block per
   contract breach with the exact uncovered items.
2. `e2e-results.json` has the same data: `scenarios[]`, `coverage.routes.uncovered`,
   `coverage.mcpTools.uncovered`, `coverage.nodeTypes.uncovered`, `coverage.flows`,
   `gates.failures`.
3. A new route or tool without a scenario fails strict with its name. Either write the
   scenario (preferred) or add a manifest exclusion with a reviewable reason.
4. A scenario that starts failing after a server change is a contract change. Decide whether
   the server or the scenario is wrong before touching either.
5. Every failure reruns once on a fresh API (`RERUN <scenario> ...` in the console). A pass
   there prints `FLAKY` and keeps the run green; the row in `scenarios[]` has status
   `flaky`, both `attempts`, and the first attempt's error. A flaky scenario is still a
   bug: read the first attempt's error and the API log tail printed above it.
6. A scenario that flakes repeatedly can go into `scripts/e2e/quarantine.json` with an
   owner, a reason and an `expires` date. It keeps running and reporting as
   `FAIL (quarantined)` without failing the run. The entry fails the run the day after it
   expires, so fix the scenario or extend the entry with a reason.

## Benchmarks

Every `ctx.api` call records its latency. The result JSON carries p50, p95, max and count
per route group and overall. Diff two runs:

```bash
bun run e2e --json /tmp/before.json
bun run e2e --json /tmp/after.json
bun run e2e:bench /tmp/before.json /tmp/after.json
```

The suite runs with a fresh database and loopback networking, so the numbers are a
regression signal for server work per request, not a capacity figure. Run both sides on the
same machine, back to back.

### In CI

The **E2E Contract** job uploads the merged `e2e-results.json` in the `e2e-contract-results`
artifact. Each shard's own result is `e2e-shard-<i>.json` in one of the five
`e2e-contract-shard-<runner>-attempt-<n>` artifacts.
Download two reports and compare them locally with `bun run e2e:bench`.
Use runs from the same environment because timing depends on runner load.
The job uses only `contents: read` permission.

### Commit budget

`.github/workflows/nightly-commit-budget.yml` checks the PostgreSQL commit budget
(`scripts/e2e/bench-budget.json`). An external scheduler dispatches it on `main` daily. Six
`measure` jobs run one sixth of the suite each, on SQLite and on PostgreSQL 18 with pgvector.
The `report` job compares, per scenario, the most PostgreSQL commits and write statements of
one HTTP request with the budget. The budget guards the slow path: one commit per row costs
one WAL flush per row on PostgreSQL and nearly nothing on SQLite. Scenario totals are no gate:
pollers and timers make them change with time. The job summary also has the PostgreSQL / SQLite
duration ratio per scenario, for information only.

On `main`, a failure opens the issue "Nightly PostgreSQL commit budget exceeded" (label
`bug`), or comments on the open one. The first green run closes it. A dispatch on another
branch only reports in its summary.

To read a failure, open the job summary. Each row is a scenario over budget: the request
with the most commits, and measured / budget for commits and write statements. Reproduce it
locally:

```bash
bun run e2e:bench --check --only <scenario>
```

Then find the change that added commits to that request, usually a loop that commits once
per row. When
the new count is intended, regenerate the entry in the same PR:
`bun run e2e:bench --write-budget --only <scenario>`. To regenerate the whole budget from CI,
dispatch the workflow with `write_budget=true` and commit the `bench-budget` artifact.
"Not checked" scenarios had no passing first attempt. "Not measured" means a band left no
result, which fails the check. "No budget yet" lists new scenarios: regenerate to add them.
Authoring details: [scripts/e2e/README.md](../scripts/e2e/README.md#commit-budget).

## CI

`.github/workflows/merge-gate.yml` runs the suite as 20 shards on SQLite, in five **E2E Contract
(runner r/5)** jobs, and as 28 shards on Postgres, in seven **E2E Contract on Postgres (runner
r/7)** jobs. Each job runs four shards side by side with `scripts/e2e/run-shards.sh`, because one
shard keeps a runner about 30% busy: runner r of 5 takes shards r, r+5, r+10 and r+15. Every shard
has its own API process, database, ports and mocks, and its log lines start with `[<shard>/20]`.
The **Repository Checks** job runs `check-e2e-boundary.sh` and `e2e:tsc`. A shard fails only on its own scenarios and the
quarantine file. It does not gate coverage: alone it covers part of the surface.

The **E2E Contract** job then runs `bun scripts/e2e/merge.ts --strict` once per engine: on the
20 shard results of SQLite and on the 28 of Postgres. It unions their calls, tools, node types and
state values and computes coverage once, so a surface covered in any shard counts. It applies
`--strict` and the minimums, carries `flaky` and quarantined rows into its summary, and fails when
a shard result is missing, duplicated or red. It needs no `bun install`. The Merge Gate needs it.

To reproduce a red merge locally, download the five `e2e-contract-shard-<runner>-attempt-<n>` artifacts and
run the same `merge.ts` command on them. The nightly workflow runs unsharded, plus real
harness legs.

On a PR, each shard also runs with `--coverage` and its runner uploads
`e2e-coverage-shard-<runner>-attempt-<n>` (one lcov per API process). The **E2E Contract** job then runs `diff-coverage.ts --base HEAD^1` (HEAD is
the PR merge commit) and builds one sticky comment, `<!-- e2e-coverage -->`: covered over
changed API lines, per file, with the uncovered line ranges. The **E2E Coverage Comment** job
posts it. It is the only job with `pull-requests: write`, and it checks out no PR code. It
never blocks. Every coverage step is `continue-on-error`, and a coverage problem becomes a
comment that says so. A PR that changes no executable API line gets a one-line comment. Fork
PRs skip the post; the comment text is still in the E2E Contract job summary.
Coverage made one local full run about 8% slower (299 s against 278 s, 124 of 124 pass both ways). Rules for scope
and exemptions: [scripts/e2e/README.md § Changed lines](../scripts/e2e/README.md#changed-lines---coverage).

## Relation to unit tests

The strict suite is the outer contract. Unit tests remain for logic that the black box cannot
reach with a deterministic input (parsers, scrubbers, scheduling math, migrations against
fixtures). When a unit test only re-checks what a scenario already proves end to end, it is a
candidate for deletion.

### Retiring unit tests

Retire in batches, one domain per PR, and only after the strict suite has been green on `main`
for that domain. The method:

1. Pick a unit test file. Find the flows in `coverage-manifest.json` that cover its subject
   (`grep -l <route or tool> scripts/e2e/scenarios/*.ts`).
2. For each `test(...)` in the file, ask: does a scenario assert this behaviour through the API
   with a persisted effect? If yes, the test is redundant. If the test pins an internal detail
   (a helper's return value, a SQL shape, an error class) that no API contract exposes, it stays.
3. Delete the redundant tests, run `bun run e2e --strict` and the remaining unit tests of the
   area, and note the deleted names in the PR so a reviewer can object.

`bun scripts/e2e/unit-overlap.ts` prints the current list: every unit test file that drives the
server over HTTP or MCP, the route templates and tools it names, and a verdict (candidate,
review, keep). It is a starting list for a human review, never a deletion script.

First batch (highest overlap; every one boots the real server and drives it over HTTP or MCP,
which is exactly what the scenarios do): `src/tests/http-api-integration.test.ts`,
`events-http.test.ts`, `agentfs-proxy.test.ts`, `kv-page-proxy.test.ts`, `page-proxy.test.ts`,
`page-proxy-authed.test.ts`, `page-guest-session.test.ts`, `memory-rate-endpoint.test.ts`,
`memory-edges.test.ts`, `realtime-transport.test.ts`, `rbac-wire-e2e.test.ts`,
`scripts-mcp-e2e.test.ts`, `script-workflows-runtime-e2e.test.ts`, `workflow-e2e.test.ts`.

Keep, whatever the overlap: migration tests, `secret-scrubber`, `db-client` transaction
semantics, the model catalog and pricing math, prompt-template rendering, and anything that
runs the harness adapters against fake providers (`claude-routes-e2e`, `fake-codex-app-server`).
