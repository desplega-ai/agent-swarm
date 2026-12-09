---
date: 2026-12-04T17:15:00+01:00
topic: "Native Antigravity CLI provider and OAuth/CLI authentication"
status: done
---

# Native Antigravity CLI Provider and Auth

## Goal
Add Google Antigravity (`HARNESS_PROVIDER=antigravity`) as a first-class native CLI harness backed by `agy` (v1.5.24), with full dashboard UI integration, model catalog/pricing/effort support, Docker worker pinning, and Codex-style authentication (browser OAuth URL + callback code/URL flow in UI, `agent-swarm antigravity-login` CLI command, multi-account OAuth pooling, plus `GEMINI_API_KEY` and GCP ADC support).

## Decisions
- Waived one-shot scope gate and implemented end-to-end in this session: Taras approved via AskUserQuestion (asked)
- Runtime protocol: native `agy` CLI headless NDJSON (`agy --input-format stream-json --output-format stream-json`): multi-turn stdin/stdout, native `--json-schema`, `--model`, `--effort`, per-step token usage, and queued steering (assumed)
- Auth storage format: exact `agy` file storage schema at `~/.gemini/antigravity-cli/antigravity-oauth-token` (`{ token: { access_token, token_type, refresh_token, expiry }, auth_method: "consumer", id_token_email }`) with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`: live-verified `silent auth succeeded` against `agy` 1.5.24 (assumed)
- Zero hardcoded OAuth client secrets: UI and CLI interactive OAuth spawns `agy acp --login` (with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`) so `agy` handles Google's installed-app OAuth exchange; also supports direct Google OAuth2 PKCE HTTP flow when `ANTIGRAVITY_OAUTH_CLIENT_SECRET` (or loopback `ANTIGRAVITY_OAUTH_BASE_URL` for Vercel `emulate` tests) is configured (assumed)
- Storage: `antigravity_oauth_<slot>` encrypted global rows in `swarm_config` + `listAntigravityOauthConfigs()` on `ConfigRepository` (SQLite + Postgres): mirrors `codex_oauth_<slot>` with zero new DB migrations (assumed)

## Todo
- [x] Research `agy` CLI auth, file token storage, MCP config, stream-json format, T3 Code, and repo seams
- [x] Phase 1: Model catalog, pricing, reasoning effort, and shared types (`packages/model-catalog`, `src/types.ts`, `src/be/*`)
- [x] Phase 2: Antigravity OAuth module, storage repo method, HTTP routes (auth + accounts), CLI `antigravity-login`, and runner pool selection
- [x] Phase 3: Native `AntigravityAdapter` (`src/providers/antigravity-adapter.ts`), prompt template, credentials check, runtime dependencies, Docker + entrypoint, live skill sync
- [x] Phase 4: Dashboard UI (`apps/ui`: harness icon, Connect AI providers, `<AntigravitySignIn />` + accounts list + flow hook, sidebar health badge, agent runtime models, logs parser)
- [x] Phase 5: Regenerate OpenAPI, extension/script types, claude-mod logs-parser, pricing docs
- [x] Phase 6: Add comprehensive unit and integration tests (adapter, OAuth/routes with Vercel `emulate` Google service, CLI login, UI/catalog/logs-parser) and run full verification + two-axis code review

## Code Review Findings Resolved
- Fixed dangling `setTimeout` handles in `startAgyCliOAuthSession` (`src/providers/antigravity-oauth/flow.ts`) and stripped trailing punctuation in `extractAntigravityAuthUrl`.
- Switched `materializeAntigravityTokenFile` (`src/providers/antigravity-oauth/token-file.ts`) to `writeFile(..., { mode: 0o600 })` to eliminate the brief pre-`chmod` window.
- Added `unref()`'d expiration timers per active flow in `src/http/antigravity-oauth-auth.ts` so abandoned UI sign-in sessions automatically clean up spawned `agy` subprocesses and temp `$HOME` directories.
- Removed unnecessary shared-`$HOME` token write in `src/commands/runner.ts` (`resolveAntigravityOAuthCredentialInfo`) so concurrent tasks on one worker stay fully isolated via per-session temp `$HOME`.
- Replaced shell string interpolation in `openBrowser` (`src/commands/antigravity-login.ts`) with argv-array `Bun.spawn`.
- Wired `useAntigravityAccounts()` into `apps/ui/src/components/layout/app-sidebar.tsx` (`unhealthyCredentialCount`) so failing Antigravity accounts light up the sidebar indicator.
- Added `antigravity` (`~/.gemini/config/skills`) to `src/utils/skill-fs-writer.ts` and `Dockerfile.worker` so baked-in and live-synced skills are available to Antigravity workers.
- Hardened API config guards: added `AGY_BINARY`/`ANTIGRAVITY_BINARY` to `API_PROCESS_CONTROL_ENV_KEYS`, `ANTIGRAVITY_OAUTH_CLIENT_ID`/`ANTIGRAVITY_OAUTH_REDIRECT_URI` to `RESERVED_KEYS`, `ANTIGRAVITY_OAUTH_CLIENT_SECRET` to `ENV_EXPORT_RESTRICTED_KEYS` + `API_ONLY_ENV_KEYS`, excluded `antigravity_oauth*`/`codex_oauth*` from `getInjectableGlobalConfigs`, and allowlisted env vars for `startAgyCliOAuthSession`.
- Fixed UI `AgentRuntimeSettings` provider label match (`"Google Antigravity"`), multi-slot OAuth detection, `AGY_ADC_AUTH` truthy check, `findKnownModel` lookup, and `CallUsage["harness"]` + `call_usage` / `parse_error` log items (`tsc -p apps/ui/tsconfig.app.json` passes with 0 errors).
- Recognized Antigravity catalog models in `isKnownCatalogModel` (`src/be/model-validation.ts`), wired Antigravity auth-failure benching in `src/commands/runner.ts`, merged installed custom MCP servers and linked `~/.config/gcloud` for ADC in `src/providers/antigravity-adapter.ts`, and added Google AI Pro/Ultra plans in `src/utils/subscription-plans.ts`.
- Note: refreshed access-token write-back in `AntigravitySession` stays best-effort because Google OAuth refresh tokens are reusable across sessions (unlike OpenAI Codex single-use rotating refresh tokens).

## Verification
- `bun run tsc:check:tsc` (pass)
- `bun tsc --noEmit -p apps/ui/tsconfig.json` (pass)
- `bun run e2e:tsc` (pass)
- `bun test src/tests/antigravity-adapter.test.ts src/tests/antigravity-oauth.test.ts src/tests/antigravity-login.test.ts src/tests/provider-registration.test.ts src/tests/provider-runtime-dependencies.test.ts src/tests/provider-steering-capabilities.test.ts src/tests/entrypoint-export-to-env.test.ts src/tests/model-tier-resolution.test.ts src/tests/seed-model-profiles.test.ts src/tests/explicit-model-validation.test.ts packages/model-catalog packages/storage-sqlite/test/config.test.ts` (pass)
- `cd apps/ui && bun test src/lib/ai-providers.test.ts src/lib/agent-runtime-models.test.ts tests/antigravity-logs-parser.test.ts src/architecture.test.ts` (pass)
- `bun run lint` and `cd apps/ui && bun run lint` (pass)
- `bun run check:rbac-coverage`, `bun run check:openapi-response-coverage`, `bun run check:claude-mod`, `bun run check:db-boundary`, `bun run check:dep-graph`, `bun run check:test-ports`, `bun run check:test-spawn-sync`, `bun run check:storage-boundary` (pass)
