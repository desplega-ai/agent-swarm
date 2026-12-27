# ui-e2e

Playwright suite for `apps/ui`. Every Playwright worker gets its own fresh, seeded API. The dashboard is the production build served from `apps/ui/dist`.

Run it from the repo root:

```bash
bun run e2e:ui                                   # build apps/ui, then run everything
bun run e2e:ui -- --no-build --grep @smoke       # routes only, reuse the build
bun run e2e:ui -- --headed specs/pages.spec.ts   # watch one spec
bun run e2e:ui:tsc                               # typecheck both halves
```

The full recipe, the env table, and the CI notes live in [LOCAL_TESTING.md](../../LOCAL_TESTING.md#ui-e2e-bun-run-e2eui).

## Layout

| Path | Runtime | Role |
|---|---|---|
| `boot/run.ts` | Bun | Root entry (`bun run e2e:ui`). Reads the target, builds the UI, spawns the Playwright bin. |
| `boot/sut.ts` | Bun | Per-worker API. Starts the server through `scripts/e2e/sut.ts`, seeds it, writes the manifest, blocks on stdin. |
| `boot/seed.ts` | Bun | API-driven seed plus the `bun:sqlite` escape hatch. Idempotent, every name `e2e-` prefixed. |
| `boot/seed-cli.ts` | Bun | `seed()` as a CLI for remote runs. |
| `boot/policy.ts` | both | Target resolution (`readTarget`) and the production host refusal. No Bun or Node APIs. |
| `boot/manifest.ts` | both | The `SeedManifest` type. |
| `global-setup.ts` | Node | Static server for `apps/ui/dist` on a free port (`E2E_UI_URL`), remote seeding. |
| `fixtures/index.ts` | Node | `swarm`, `seed`, `api`, `clean`, plus the `baseURL` and `storageState` overrides. |
| `fixtures/feedback.ts` | Node | A stub of the feedback endpoint, and the feedback popup that opens by itself. |
| `specs/` | Node | `home`, the route smoke (`routes.ts` + `smoke.spec.ts`), `tasks`, `configuration`, `pages`, and `sessions-v2` (desktop tests on `chromium`, the phone test on `mobile-iphone`). |
| `reporter/summary.ts` | Node | Writes `test-results/summary.json`, including `titlePath` (the describe-block path plus the test's own title) and `attachments` (each attachment's name, contentType, and path). |
| `reporter/comment.ts` | Node | Turns summaries into the sticky PR comment. |
| `reporter/publish-plan.ts` | Node | Turns summaries into the agent-fs upload plan and the comment image pick. |
| `reporter/publish-artifacts.ts` | Node | Uploads screenshots, traces, and summaries to agent-fs, writes `artifacts.json` and `images.json`. |
| `reporter/ingest-payload.ts` | Node | Builds the tracker v1 payload from a shard summary plus `artifacts.json`. |
| `boot/shard.ts` | Bun | Duration-balanced shard plan from `shard-weights.json`; sets `UI_E2E_SHARD` for the reporters. |
| `reporter/shard-weights.ts` | Node | Rebuilds `shard-weights.json` from a run's `summary.json` files. |
| `reporter/coverage.ts` | Node | Merges the shards' lcov files into `coverage.json` (the tracker's `coverage` block) and one lcov. |
| `fixtures/coverage.ts` | Node | V8 JS coverage options and the per-test start and stop (`UI_E2E_COVERAGE=1`). |
| `reporter/ingest.ts` | Node | Posts one payload per shard to the tracker endpoint. |
| `reporter/cli.ts` | Node | Shared flag parser. |
| `reporter/ui-e2e-ingest.v1.schema.json` | n/a | Vendored copy of the tracker's frozen v1 schema. The oracle for the payload unit tests. |

Two tsconfigs cover the two runtimes: `tsconfig.json` (Node, `specs`, `fixtures`, `reporter`, `global-setup.ts`) and `tsconfig.boot.json` (Bun, `boot/`). `bun run e2e:ui:tsc` runs both.

## Boot handshake

1. The `swarm` worker fixture spawns `bun boot/sut.ts --sut-env APP_URL=<E2E_UI_URL>`.
2. The child starts the API on a free port from the worker's own range, with a temp SQLite file, runs the seed, and writes `<db>.seed.json`.
3. The child prints one JSON line: `{ apiUrl, apiKey, dbPath, manifestPath }`. Nothing else goes to stdout.
4. The fixture reads the manifest and serves tests. When the worker ends it closes the child's stdin. EOF, SIGTERM, or SIGINT stop the API and delete the temp files.

`APP_URL` puts the UI origin on the API's CSP `frame-ancestors` list. `HEARTBEAT_DISABLE=true` keeps the backdated in-progress task stalled. `SWARM_DEV_MODE=true` bypasses the dashboard's version gates, so the suite drives surfaces that need a newer API than `package.json` (sessions v2). `E2E_KEEP=1` keeps the DB, the log, and the manifest.

## Fixtures

| Fixture | Scope | Gives |
|---|---|---|
| `swarm` | worker | `{ apiUrl, apiKey, manifest }`. Remote mode returns the env target and skips the spawn. |
| `seed` | test | The manifest, or `null` in a remote run without `E2E_REMOTE_SEED=1`. Guard with `test.skip(!seed, ...)`. |
| `api` | test | `get`, `post`, `put`, `delete` against the worker API with the bearer. |
| `asUser` | test | `asUser(userId)` mints a token for the user. It gives `api` with that token, and `open()`: a tab in its own context whose connection holds the token. The teardown revokes the token. |
| `context` | test | The default browser context, with the Monaco editor served from the installed `monaco-editor` package instead of cdn.jsdelivr.net. `asUser().open()` gets it too. A spec that calls `browser.newContext()` itself does not. |
| `clean` | test, auto | Collects console errors and `/api` responses with status 400 or higher. `assertClean()` fails with both lists. |
| `storageState` | test | Pre-writes `agent-swarm-connections` (the active connection), `swarm:v1:<apiUrl>:current-user` (the identity), a freshly dismissed `swarm:feedback-popup:v1:<apiUrl>:<userId>`, a dismissed GitHub star nudge (`swarm:v1:<apiUrl>:github-star-nudge:<userId>:done`, a persistent toast over the phone composer), and `agent-swarm-sessions-v2-guide=off` (the sessions v2 first-run guide) so no dialog blocks the dashboard. |

Two console errors are ignored on purpose, each with a comment in `fixtures/index.ts`: the browser SDK's `/@swarm/config` probe inside `/p/:id` (the pages API does not serve that route yet) and, only in remote mode with the static build, the CSP `frame-ancestors` violation for the page preview.

## Seed manifest

```json
{
  "user": { "id": "...", "name": "e2e-user" },
  "agents": { "lead": "...", "workerA": "...", "workerB": "..." },
  "tasks": {
    "pool": ["...", "..."],
    "inProgress": "...", "completed": "...", "failed": "...",
    "pendingLead": "...", "offered": "...", "draft": "...",
    "codexLogs": "..."
  },
  "pages": { "public": { "id": "...", "apiUrl": "..." }, "authed": { "id": "...", "apiUrl": "..." } },
  "session": { "id": "e2e-session-1" },
  "sessionChain": {
    "groupKey": "shared/e2e-sessions/", "groupName": "e2e-sessions",
    "title": "e2e grouped session", "root": "...", "child": "...",
    "teammate": { "id": "...", "name": "e2e-teammate" }
  },
  "memory": { "name": "e2e memory" }
}
```

`sessionChain` is one session for the sessions v2 view: a `ui` root that `e2e-user` requested in the `e2e-sessions` group, one follow-up task, and a read share with the second user `e2e-teammate`.

The escape hatch backdates the in-progress task by 45 minutes (stalled) and `e2e-worker-b` by one day. Finishing the two worker tasks makes the API create two lead follow-up tasks, so a seeded DB holds thirteen tasks: the eleven seeded rows plus those two. `tasks.codexLogs` is a second running task on `e2e-worker-a` that only `codex-logs.spec.ts` writes logs to, so `tasks.spec.ts` always reads the seeded log on `tasks.inProgress`.

## Remote mode

| Variable | Effect |
|---|---|
| `E2E_API_URL` | Target API. `api.desplega.agent-swarm.dev` and `cloud.agent-swarm.dev` are refused. |
| `E2E_API_KEY` | Bearer for that API. Required with `E2E_API_URL`. |
| `E2E_UI_URL` | Deployed dashboard to drive. Without it the static build serves the UI. |
| `E2E_REMOTE_SEED=1` | Seed once per run (idempotent). Without it seeded specs and id routes are skipped. |

Specs tagged `@local` run only in local mode: assertions on escape-hatch state, and tests that edit or reset shared target state such as the tier seed profiles.

The target API must be 2.5.1 or later, or run with `SWARM_DEV_MODE=true`, for `sessions-v2.spec.ts` and the phone test in `composer-enter-key.spec.ts`. An older API shows the Sessions upgrade screen, and those tests fail.

## CI

`.github/workflows/ui-e2e-shards.yml` runs eleven shards, one runner each. Merge Gate calls it on pull requests and merge groups that touch the UI, the API, or this package, and needs it. `.github/workflows/ui-e2e.yml` calls it on manual dispatch. An external scheduler dispatches that on `main` nightly at 03:00 UTC, and a dispatch on `main` reports to the tracker as a nightly run. A merge group reports as `main`.

`boot/run.ts` turns `--shard=i/n` into a file list: `boot/shard.ts` packs the spec files into shards by `shard-weights.json` (seconds of test time per file from a CI run), so the shards take about the same time. Refresh the weights with `reporter/shard-weights.ts` when they drift (its header has the commands). `playwright.config.ts` sets `fullyParallel: true` (a shard's files spread over its workers by test) and `retries: 0`: a spec that fails once fails its shard. With `UI_E2E_COVERAGE=1`, `boot/run.ts` builds with `--sourcemap`, the `page` fixture records V8 JS coverage per test (`fixtures/coverage.ts`), and global teardown writes `coverage/lcov.info`. Only the test's own `page` is measured, and only files the browser loads count.

The report job in `.github/workflows/ui-e2e-report.yml` resolves the run context once: trigger, target, sha, ref, and PR number. Every later step reads that context. It merges the blob reports into the `ui-e2e-html-report` artifact. For every same-repo event, it uploads screenshots, traces, and each shard's `summary.json` to agent-fs. It merges the shards' lcov with `reporter/coverage.ts` into `coverage.json`. It builds the sticky PR comment from every `summary.json` and the coverage. Except on `pull_request`, it ingests one payload per shard into the UI E2E tracker (v2 with `suite: "ui"` when coverage exists; the first payload carries it). On `merge_group` it runs the reporter from the group's base commit, because it holds the secrets. It uploads the ingest payloads and `artifacts.json` as the `ui-e2e-ingest-payloads` artifact for review.

The report job is informational: Merge Gate does not need it, and every external step is `continue-on-error`. Screenshot links need the `E2E_AGENT_FS_*` repository secrets. Without them the comment carries the text table only. Tracker ingest needs `UI_E2E_INGEST_URL` and `UI_E2E_INGEST_BEARER`. Without them ingest is skipped. `merge-gate.yml`'s `ui-lint` job typechecks and lints this package.

## Hooks for the next phases

- P2 is done. `reporter/ingest-payload.ts` builds the tracker v1 payload from `summary.json` and `artifacts.json`. `reporter/ui-e2e-ingest.v1.schema.json` is a verbatim copy of the tracker's frozen v1 contract (`desplega-ai/agent-work`, `workflows/ui-e2e-tracker/schema/`). Do not edit it here.
- The swarm exploratory runner (P3) reuses this payload shape. It adds `runner: swarm-worker`, a `findings` list, and a `cost` block.
- The fixture name `ai` is reserved for `pw.ai` (P4, `DES-782`).
- The swarm exploratory runner (P3) reuses `boot/sut.ts` and the seed inside a worker.
