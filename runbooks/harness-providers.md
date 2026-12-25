# Harness providers runbook

Operational rules for editing or adding harness providers (claude, codex, opencode, pi, devin, acp, dsh, cursor, amp, grok, fx, vibe, future).

## Supported providers

| Provider | `HARNESS_PROVIDER` | Adapter | Notes |
|----------|--------------------|---------|-------|
| Claude Code | `claude` | `ClaudeAdapter` | Agent SDK transport by default; optional CLI transport |
| Codex | `codex` | `CodexAdapter` | Starts a fresh `codex app-server` for each task. OpenAI/ChatGPT OAuth |
| opencode | `opencode` | `OpencodeAdapter` | Spawns `opencode` CLI; OpenRouter primary, plus NaN (`nan/*`) and Helmcode (`helmcode/*`); agent-swarm plugin auto-injected. See [harness-configuration § Opencode](/docs/guides/harness-configuration#opencode) and [NaN and Helmcode](#nan-and-helmcode-pi-opencode) below |
| pi-mono | `pi` | `PiMonoAdapter` | In-process library; OpenRouter, Anthropic, NaN (`nan/*`), Helmcode (`helmcode/*`), Amazon Bedrock (via `MODEL_OVERRIDE=amazon-bedrock/*` — see Bedrock auth below), or the ChatGPT subscription pool (`openai-codex/*`; a bare or `openai/` Codex-line GPT id moves there when the pool has a slot, see [Codex OAuth § Using the pool from pi](/docs/guides/provider-auth/codex-oauth#using-the-pool-from-pi)). Every other provider pi-ai ships a catalog for (`fireworks/*`, `deepseek/*`, `xai/*`, ...) works from that provider's own key var, recognised from pi-ai rather than listed here |
| Devin | `devin` | `DevinAdapter` | Cloud-managed via Cognition `/sessions` API |
| Claude Managed | `claude-managed` | `ClaudeManagedAdapter` | Anthropic managed sandbox; SSE relay |
| ACP | `acp` | `ACPAdapter` | Curated `opencode`, `gemini`, `copilot`, `qwen`, `kiro` and `goose` presets or a custom [Agent Client Protocol](https://agentclientprotocol.com) command. Session knobs such as model use `session/set_config_option` when advertised, with target-specific startup fallbacks. No swarm-side *model-provider* credential — the target owns its own model auth. The target receives a session-scoped `aseph_` token as the swarm MCP bearer, granting that agent's swarm MCP access for up to 24 hours, so point custom targets only at binaries you trust |
| DeepSeek Harness | `dsh` | `DshAdapter` | Spawns `dsh --profile headless --json` per task; OpenRouter or direct DeepSeek API. See [DeepSeek Harness](#deepseek-harness-dsh) below |
| Amp | `amp` | `AmpAdapter` | Spawns `amp -x --stream-json --stream-json-input` per task; `AMP_API_KEY`; every thread is stored on ampcode.com. See [Amp](#amp-amp) below |
| Cursor | `cursor` | `CursorAdapter` | In-process `@cursor/sdk` local runtime; inference on Cursor's hosted models with `CURSOR_API_KEY`. See [Cursor](#cursor-cursor) below |
| Grok | `grok` | `GrokAdapter` | Grok Build plan (`GROK_BUILD_API_KEY`): in-process `@cursor/sdk`, shared with `CursorAdapter`. API keys: xAI Grok CLI as an ACP server (`grok agent --no-leader stdio`) on the shared ACP client; `XAI_API_KEY`, or `OPENROUTER_API_KEY` for `openrouter/<id>` models. See [Grok](#grok-grok) below |
| fx | `fx` | `FxAdapter` | Vercel Labs' fx as an ACP server (`fx acp`) on the shared ACP client; `OPENROUTER_API_KEY`, `OPENAI_API_KEY` or `AI_GATEWAY_API_KEY` by model route. See [fx](#fx-fx) below |
| Mistral Vibe | `vibe` | `VibeAdapter` | `vibe-acp` on the shared ACP client; pooled `MISTRAL_API_KEY`; a fresh `VIBE_HOME` per session. See [Mistral Vibe](#mistral-vibe-vibe) below |

## Subscription-first credentials

Each harness declares a `chatgptSubscriptionTrait` in `packages/model-catalog/src/chatgpt-subscription.ts`. The runner's one resolver, `resolveSubscriptionFirst`, reads it: a `codex_oauth` pool slot serves OpenAI models first, and `OPENAI_API_KEY` is the fallback only when the pool has no slot.

| Trait | Harness | OpenAI model on a slot |
|---|---|---|
| `native` | codex | the bare id, unchanged (a standalone `~/.codex/auth.json` also counts) |
| `prefixed` | pi | `openai-codex/<id>`; a bare or `openai/` Codex-line GPT id moves there |
| `unsupported` | opencode, every other harness | never; `reason` says why |

A new harness that can run the ChatGPT subscription adds its trait there, in the same PR as the adapter support.

## Worker API readiness

Before any provider restores configuration, `docker-entrypoint.sh` calls the
standalone `src/commands/entrypoint-api-readiness.ts` step. It runs in the
entrypoint's existing root phase. It performs an unauthenticated `GET /health`,
writes no files and receives no API key argument.

`WORKER_API_READY_TIMEOUT_SECONDS` remains a positive integer with a 90-second
default, including when the environment value is empty. Failures retry once per
second. Each Bun fetch, including its response body, is bounded by three seconds
or the remaining overall deadline, whichever is shorter. Redirects count as
success without being followed, matching the previous `curl -f` behavior.
Timeout and invalid configuration retain the `[entrypoint] FATAL:` messages and
nonzero exit status, so provider initialization never continues after failure.

The step injects its HTTP probe, clock, sleep and logger for unit tests.
`src/tests/entrypoint-api-readiness.test.ts` also runs the real Bash shim and Bun
module against local HTTP servers. This is a per-step migration from Bash
tracked in #2047. Other boot stages still run in the shell.

## Testing worker profile sync

When spawning a worker in a test, give it a temporary `HOME` and set
`SWARM_WORKSPACE_DIR` to its own workspace. The runner and hooks use that
directory for the profile mirrors, pre-boot backups, `identity-baselines.json`
and its lock. With the variable unset, workers use the container's `/workspace`
and keep the baseline file in `/tmp`.

New and resumed local OpenCode tasks build the prompt and private `CLAUDE.md`
and `TOOLS.md` copies from one `/me` snapshot. The worker keeps the last valid
snapshot if refresh fails and preserves explicit empty fields. OpenCode reads
the copies from the paths in the prompt while keeping the task's working
directory and repository instructions. Native OpenCode child sessions receive
the same private read paths, including during compaction, rather than losing
profile instructions when the shared mirrors are filtered. Changes to the copies
are not synced; use `update-profile` for persistent edits. The worker removes the
copies when the session ends or fails to start.

Workers that opt in to an isolated native OpenCode directory keep the same
snapshot paths and working directory. Swarm skips project discovery and filters
checkout instructions that OpenCode discovers as a side effect of file reads.
See the [harness provider guide](https://docs.agent-swarm.dev/docs/guides/harness-providers#isolated-native-opencode-configuration).

At boot, explicitly empty instructions also clear and baseline the shared
mirrors, archiving old content first. A later switch to a mirror-based harness
therefore cannot sync stale boot instructions over a newer server edit.
If no profile revision has loaded yet, OpenCode snapshots the persisted mirrors
instead of treating unknown fields as cleared. Missing fallback files fail
preparation without launching a session.

## Worker MCP config

Boot writes `/workspace/.mcp.json` with only the swarm HTTP server (plus the
optional agentmail server); resolved credentials are never baked in because the
per-session dispatcher re-fetches installed servers with fresh secrets (issue
#369). The same step pre-registers `mcp__<server>__*` permission patterns in
`~/.claude/settings.json`. It is skipped for claude-managed, which reads MCP
from the Anthropic agent definition instead of a local file.

`docker-entrypoint.sh` delegates this to the standalone
`src/commands/entrypoint-mcp-config.ts` Bun step in the entrypoint's root phase,
piping `API_KEY` on stdin so the key never reaches argv and passing the resolved
`MCP_URL` as an argument (it is a shell-local, never exported). An unreachable
control-plane API stays best-effort, matching the previous `curl -sf`; a
malformed `~/.claude/settings.json` still aborts the boot, now with an explicit
`[entrypoint] FATAL:` line. `src/tests/entrypoint-mcp-config.test.ts` injects the
environment, fetch and file IO, and also runs the real Bash shim. Per-step
migration tracked in #2047.

## Worker runtime dependency validation

`spawnProviderProcess` validates the selected harness with
`src/providers/runtime-dependencies.ts` before creating each provider session.
It uses that task's resolved environment and effective working directory,
including after live harness/config changes. New and resumed tasks share this boundary.

Missing dependencies no longer prevent a worker from joining. The first affected
task fails explicitly with the provider, missing executable/SDK and installation
or override guidance; the runner removes its active-session record. No provider
session starts. Install the dependency (or fix the override), then retry the task.
Successful checks are not cached, so later tasks see repairs and removed files.

CLI checks honor `CLAUDE_BINARY` (including argv prefixes and effective bridge
selection), `CODEX_PATH_OVERRIDE` / legacy `CODEX_BINARY`, `DSH_BINARY`,
`AMP_BINARY`, `GROK_BINARY`, and `FX_BINARY`. Codex prefers its runtime override,
then the legacy override, PATH, and the local npm package. ACP uses the runtime
target resolver, including unset-only custom-command fallbacks and explicit args.
OpenCode checks `OPENCODE_SDK_PATH`, global npm roots, then the local SDK package;
it does not require a CLI. Cursor checks an explicit `CURSOR_RIPGREP_PATH`.
Pi, Cursor, Devin and Claude Managed otherwise need no external CLI; their SDKs
are bundled in the worker. Preflight never executes version commands.

Unit tests inject executable/module resolution; runner regression fixtures cover
boot-selected missing binaries/SDKs and a live pi-to-Grok switch with task failure
and session cleanup. The validator ships in the worker binary, not as a shell
helper or a separate leaf-stage COPY.

## Tool-schema cost on harness bumps

On a codex, opencode or pi bump, run `bun scripts/probe-tool-schema-tokens.ts --harness <name>` and paste its table into the PR. It reports provider-reported turn-1 input tokens with and without the swarm MCP server, and how many swarm tools the request declares. On codex, a swarm-MCP delta above 2k tokens blocks the bump; on opencode, any declared swarm tool does: the new version stopped deferring MCP tools. On pi, the deferral-on leg must declare only the core set (`CORE_TOOLS`, 26 today). A `FAIL` in "swarm tool reached" means the MCP leg never connected, so its numbers do not count.

## NaN and Helmcode (pi, opencode)

NaN and Helmcode are OpenAI-compatible, flat-rate providers. Their models run
on `pi`, `opencode` and the ACP `opencode` target only; `claude` and `codex` reject `nan/*` and
`helmcode/*` with the existing harness mismatch error.

- **Keys**: `NAN_API_KEY` (alias `HELMCODE_API_NAN`; `NAN_API_KEY` wins when
  both are set) and `HELMCODE_API_KEY`. Operators enter them on the dashboard
  Integrations page (NaN and Helmcode cards); no restart is needed. The runner
  copies the alias into `NAN_API_KEY` once per task, so downstream code reads
  only `NAN_API_KEY`.
- **Pools**: both vars take comma-separated values. Each task gets one key,
  routed by model prefix (`nan/*` → `NAN_API_KEY`, `helmcode/*` →
  `HELMCODE_API_KEY`). On opencode the adapter hands the picked key to the
  provider config of the active model's provider, `openrouter` included, so
  an `OPENROUTER_API_KEY` pool also works there.
- **pi `models.json`**: each pi session loads its own copy, written to a temp
  dir from the shared `<agentDir>/models.json` plus that session's env
  (registry provider blocks, `<ID>_BASE_URL`, the OpenRouter gateway), and
  removed when the session ends. Nothing writes the shared file, so
  concurrent sessions never read each other's endpoints. A `providers.<id>`
  block already in the shared file is user-authored and wins.
- **Scrubbing**: per-task keys exist only in the task env, so the runner and
  the pi adapter register them with the scrubber. pi's error events, failure
  reason, adapter log and native `sessions/*.jsonl` are scrubbed.
- **Model ids**: NaN ids known to support tool calls are the seven in the
  provider registry, `packages/model-catalog/src/openai-compatible-providers.ts` (`nan/deepseek-v4-flash`,
  `nan/glm5.3`, `nan/glm5.3-flash`, `nan/qwen3.6`, `nan/qwen3.8-flash`,
  `nan/gemma4`, `nan/mimo-v2.6-flash`); other `nan/<id>` catalog ids are
  accepted but untested. Helmcode: `helmcode/deepseek-v4-flash`, `helmcode/glm5.3`, `helmcode/glm5.3-flash`,
  `helmcode/qwen3.6`, `helmcode/gemma4`. Helmcode is not on models.dev; its
  catalog section is synthesized from the registry (`catalog: "registry"`).
  To add a provider, see "Adding a provider" in the harness configuration guide.
- **Per-key caps**: NaN allows 60 RPM and 7 concurrent requests in total on
  the base plan (10 on premium), 5 per model on `qwen3.6`, `gemma4` and the
  `mimo` models. Helmcode allows 100 RPM, 2M TPM, and 5 concurrent requests
  per model (10 on the GLM family, DeepSeek V4.1 Flash and Qwen 3.8 Flash). One
  shared key across a fleet hits these fast; use a pool.
- **Pricing**: $0 rows under `pi` and `opencode`, so sessions record $0 with
  `costSource: "pricing-table"`. See `src/providers/pricing-sources.md`.
- **Default harness**: with no `HARNESS_PROVIDER` and no Anthropic
  credential, a NaN or Helmcode key makes the worker default to `pi`. Tier
  defaults still point at `openrouter/...`; NaN- or Helmcode-only swarms set
  `MODEL_TIER_PI_*` and `MODEL_TIER_OPENCODE_*` (see
  [model-tiers.md](./model-tiers.md)).
- **`latest:` aliases** do not cover these providers.

## Grok (`grok`)

`grokRoute(model, env)` in `src/utils/credentials.ts` picks the key and the
model of a session. Pool selection, the runner, the dependency preflight and
`GrokAdapter` all call it, so change the routing only there.

### Grok Build plan (`GROK_BUILD_API_KEY`)

- **Session.** `new CursorAdapter({ name: "grok", keyVar: "GROK_BUILD_API_KEY" })`:
  Grok Build is Cursor renamed, on the same `@cursor/sdk`. A change to
  `cursor-adapter.ts` changes both harnesses. No Grok CLI is needed.
- **Traits.** `GrokAdapter.traits` is a getter. The runner sets the non-secret
  `GROK_PLAN_CONNECTED` flag when the env holds a plan key, because the prompt
  is built before a session has its env. Steering support follows the task's
  `credentialKeyType` (`supportedModesForTask` in `src/be/steering.ts`).
- **Models.** An account lists `grok-4.7`, `grok-4.6`, `grok-4.5` and
  `composer-2.5`, not `grok-4.3` or `grok-4.20-*` (checked 2026-12-22 with
  `Cursor.models.list()`). `GROK_PLAN_MODEL` maps the tier defaults;
  API-only ids stay on `XAI_API_KEY`. `withGrokPlanParams` sends Fast off and
  256k context, because the account defaults use up the plan faster.
- **Sign-in.** `src/http/grok-build-auth.ts` runs `Cursor.auth.login()` on the
  API server with `openBrowser: false` and `store: null`. It polls the
  provider, so there is no callback URL. The minted key goes through
  `checkPoolKey` and `appendPoolKeys` and never into a response. Flows live in
  memory: an API restart ends them as `expired`. A cancelled or refused
  sign-in can leave an unused key at the provider until its 90 days end.
- **Expiry.** `api_key_status.expiresAt` holds the minted key's end.
  `getAvailableKeyIndices` reports expired keys in `expiredIndices`, and
  `resolveCredentialPools` never draws one. With only expired keys, the session
  uses `XAI_API_KEY` when it is set, unless a profile pins the plan or the model
  is a Composer one; then the task fails with `KeysExpiredError`. A pasted key
  has no known expiry.
- **MCP.** A plan session gets the agent's installed MCP servers next to the
  swarm's own, as on the CLI route. The `cursor` harness gets the swarm's only.
- **Cooldown.** A `RateLimitError` becomes a `[rate-limit]` failure, and a
  refused `Agent.create` settles as a failed session, so the runner benches the
  key and asks for the profile fallback. Two "Invalid User API Key" failures
  bench it as an auth failure. The text of a real plan-limit error is not
  recorded yet: check the bench when you first see one.
- **Test.** `bun run e2e --only grok-build-auth` drives the real SDK against a
  loopback mock (`CURSOR_BACKEND_URL`, `CURSOR_WEBSITE_URL`). Both, and
  `CURSOR_API_BASE_URL`, are deployment env only: `swarm_config` refuses them.

### API keys (`XAI_API_KEY`, `OPENROUTER_API_KEY`)

`grok agent stdio` is a spec ACP
server, so this route is a thin wrapper over `ACPAdapter` with a fixed `grok`
target profile (`grokTargetProfile` in `src/providers/acp-targets.ts`) and
`provider: "grok"` on `session_init` and `CostData`. `grok` is not an operator
`ACP_TARGET`.

The full worker image installs the pinned `@xai-official/grok-linux-*` native
binary (`GROK_VERSION` in `Dockerfile.worker`, SHA-512 verified, unpacked from
its brotli payload without the npm postinstall). The slim image has none: the
runner fails an affected task with installation guidance when the executable
is absent. `GROK_BINARY` selects a trusted preinstalled executable.

- **Spawn.** `grok agent --no-leader --always-approve [--model M]
  [--reasoning-effort E] stdio`. `--no-leader` keeps one agent process per task.
  Model and effort go on the command line, which the CLI parses before auth.
- **Isolation.** A fresh `GROK_HOME` (`swarm-grok-*` under the tmpdir) per
  session, removed when it settles. It holds `config.toml` (auto-update off,
  Codex compat off, the worker's Claude Code plugins listed in
  `[plugins].disabled`) and `requirements.toml` (`allow_managed_hooks_only =
  true`). The env turns off Claude and Cursor compat for hooks, MCP servers,
  agents and rules (`GROK_ISOLATION_ENV`). Claude skills stay on, so
  `nativeSkillDiscovery` is `true`. Verified with `grok inspect` against this
  worker's `~/.claude`: no MCP servers, `CLAUDE.md` disabled, "Hooks outside
  managed policy disabled".
- **System prompt.** `session/new` `_meta.rules`, which Grok appends to its own
  prompt. `_meta.systemPromptOverride` would replace it, tool guidance included.
  `_meta.yoloMode` is set alongside `--always-approve`.
- **Models.** A bare id runs on xAI. `openrouter/<vendor>/<id>` adds a
  `[model."openrouter/<vendor>/<id>"]` block to the session `config.toml`
  (`base_url` = `OPENROUTER_BASE_URL` or OpenRouter, `env_key =
  "OPENROUTER_API_KEY"`, `api_backend = "chat_completions"`), and that
  session's env carries `OPENROUTER_API_KEY` and never `XAI_API_KEY`. The xAI
  route passes `GROK_MODELS_BASE_URL`, `GROK_MODELS_LIST_URL` and
  `GROK_XAI_API_BASE_URL` through.
- **Logs and cost.** Grok reaches MCP tools through its `use_tool` proxy;
  `rewriteEvent` logs those calls as `mcp__<server>__<tool>` with the inner
  input. The prompt response has no ACP `usage`: `promptCost` reads
  `_meta.usage` (input includes cache reads, output excludes reasoning,
  `costUsdTicks` = 1e-10 USD) into `CostData`, and `_meta.usage.modelUsage`
  into the per-model `models` rows. The row's model and its context window
  come from `_meta.modelId`, the model that ran; on the OpenRouter route the
  reported ids keep the `openrouter/` namespace. An abort waits up to 3s for
  the `cancelled` answer so its usage is kept.
- **Models.** `harnessModelMismatch` judges grok at create, claim and spawn:
  an `xai` id (bare, or `xai/` which the adapter drops), `openrouter/<id>` or
  `latest:openrouter/...` passes; another vendor's id, namespace or alias is
  refused, so an Anthropic or OpenAI task never reaches the xAI endpoint.
- **Credentials.** Readiness is any of the three keys; Test
  connection is `GET https://api.x.ai/v1/models` (OpenRouter's `/models` when
  only that key is set). `session/new` without a valid key answers
  `-32000 Authentication required` (verified), which the adapter reports as
  "Grok rejected the credentials (XAI_API_KEY invalid or missing)".
- **Steering and resume.** None: `steerModes: []`, `canResume` false.

Not covered: a SuperGrok login (`grok login --device-auth`), which needs the
CLI's `auth.json` refresh behaviour measured first. The adapter tests replay
a recorded live session (`src/tests/fixtures/grok/`).

## fx (`fx`)

Set `HARNESS_PROVIDER=fx` and one of `OPENROUTER_API_KEY`, `OPENAI_API_KEY`
or `AI_GATEWAY_API_KEY`. fx is Vercel Labs' Apache-2.0 coding agent
(`github.com/vercel-labs/fx`, a static Zig binary). `fx acp` is a spec ACP
server, so `FxAdapter` wraps `ACPAdapter` with a fixed `fx` target profile
(`fxTargetProfile` in `src/providers/acp-targets.ts`), as grok does. `fx` is
not an operator `ACP_TARGET`. Operator guide:
[Provider Auth: fx](/docs/guides/provider-auth/fx).

The full worker image installs the pinned release binary at
`/usr/local/bin/fx` (`FX_VERSION` in `Dockerfile.worker`, SHA-512 verified per
arch, never `fx.sh/setup.sh`, which skips verification). The slim image has
none: the runner fails an affected task with installation guidance when `fx` is absent.

- **Spawn.** `fx acp --model <fxModel> --log-file <tmp>/fx-<taskId>/acp.log`
  with `FX_PROVIDER`, `FX_PERMISSION_MODE=full-access`, `FX_AUTO_UPGRADE=0`,
  `FX_NO_OPEN_BROWSER=1` and only the key the route needs. Never send
  `session/set_mode` or a `mode`/`provider` config option: fx saves them to
  `~/.fx/settings.json` for every later process. fx's `auto` mode is unusable
  headless: its reviewer held a plain swarm MCP call without ever sending
  `session/request_permission`.
- **Routing** (`resolveFxRoute` in `src/utils/fx-models.ts`):
  `openrouter/<vendor>/<id>` runs on the `openrouter` custom connection,
  `vercel/<vendor>/<id>` on the built-in `gateway` provider, a bare id on the
  `openai` custom connection. `nan/`, `helmcode/` and direct `anthropic` ids
  are refused at create and claim.
- **Settings.** No config-dir override exists, so `HOME` stays put (skills,
  git and `gh` keep working) and `ensureFxSettings()` merges the swarm-owned
  keys into `~/.fx/settings.json` atomically (temp file + rename), keeping
  every other key: `providers.openrouter`, `providers.openai` (env-var names
  only, never values), `auto_upgrade: false`, `session_titles: false`.
- **Sessions on disk.** fx keeps sessions under `~/.fx`
  (`/home/worker/.fx`), with no relocation variable. They accumulate per
  worker and nothing prunes them yet; workspace-retention and disk cleanup
  must include that path.
- **MCP.** The swarm server goes in `session/new` as Streamable HTTP. fx
  rejects a non-HTTPS, non-loopback URL (`-32602 "MCP server url must be a
  valid HTTPS or explicit loopback HTTP endpoint"`), so with a plain
  `http://api:3013` the adapter starts the `127.0.0.1` forwarder
  (`src/providers/mcp-loopback-proxy.ts`) per session and stops it in
  `finish()`. SSE servers are dropped with a warning. Tools are named
  `mcp_<server>_<tool>`; the swarm tool schemas exceed fx's 64 KiB
  always-loaded budget, so fx defers them behind `toolbox` (`search`, then
  `run` with `arguments`; 0.0.17 rejects a direct call to a deferred tool). Keep
  that deferral on: turning it off took turn input from 89.5k to 162.8k
  tokens on the same prompt.
- **System prompt.** ACP `systemPrompt` (append mode), capped by fx at 64 KiB.
  Over 60 KiB, the full prompt goes to `<tmp>/fx-<taskId>/SYSTEM.md` and fx
  gets the first 56 KiB plus a line to read that file first. The
  `[context] ...` notice fx streams as an `agent_message_chunk` becomes a
  `custom` `fx_context_notice` event and never reaches task output.
- **Steering, resume, cancel.** Native steer (above). `session/resume` in a
  new `fx acp` process restores history and the appended prompt; the runner
  still uses the context preamble for follow-ups (see
  [Native session resume is deprecated](#native-session-resume-is-deprecated-2026-05-28)).
  `session/cancel` stops the running tool and returns usage; the adapter kills
  the process tree.
- **Cost.** `usage { inputTokens, outputTokens }` per prompt and
  `usage_update { used, size }` for context. No USD and no cache split, and
  sub-agent and helper-model calls are excluded, so rows are a
  `pricing-table` estimate. `session_init` carries `agentInfo.version`.
- **Effort.** Only on the `gateway` route, when fx advertises an `effort`
  option. Custom connections have no reasoning controls.

Not covered: NaN and Helmcode. fx 0.0.18 and earlier failed every NaN model
with `InconsistentFinishReason` (NaN's trailing usage chunk has a choice with
no `finish_reason`). fx 0.0.19 accepts that chunk shape (a local
chat-completions SSE replay returns OK; [upstream regression
test](https://github.com/vercel-labs/fx/blob/v0.0.19/src/gateway/chat_completions_protocol.zig#L2330)),
but no live NaN or Helmcode model has run on it, so the refusal stays until one
does. Also not covered: Anthropic keys (no Messages protocol, no custom-header auth), fx's Codex and
Grok subscription logins, `fx ask`, Ultrafast and `auto` mode. The AI Gateway
route has not run live.

**Bumping fx.** Change `FX_VERSION` and both `FX_SHA512_*` pins in
`Dockerfile.worker` and `FX_PINNED_VERSION` in `src/providers/fx-adapter.ts`
together (a unit test asserts the two versions match). Get each pin with
`curl -fsSL https://releases.fx.sh/v<version>/fx-linux-<x86_64|aarch64>.tar.gz | sha512sum`.
Then build `worker-full` and run `bun run e2e --only health --harness fx`
in it with `OPENROUTER_API_KEY` set, plus
`bun run test:root -- src/tests/fx-adapter.test.ts`. fx is pre-1.0 and has
renamed modes and changed ACP shapes between patch releases, so never skip
the e2e run.

## Amp (`amp`)

Set `HARNESS_PROVIDER=amp` and `AMP_API_KEY`. Amp is a proprietary CLI and a hosted
service: every thread (prompts, tool calls, tool output) is stored on ampcode.com.
The adapter passes `--visibility private`; there is no local-only mode, and Amp's
own storage is outside any model vendor's retention setting. Accept that data
flow before using it, and read [the terms](https://ampcode.com/terms) before
publishing an image that contains the binary.

The full worker image installs the pinned `@ampcode/cli` platform binary
(`AMP_VERSION` in `Dockerfile.worker`, SHA-512 verified, equal to `AMP_PACKAGE` in
`src/providers/amp-adapter.ts`; a test fails when they drift). The slim image has no
amp: the entrypoint and adapter fail when the executable is absent. `AMP_BINARY`
selects a trusted preinstalled executable. Amp releases several times a day and
auto-updates by default; the per-task settings turn that off. Bump the version
with a live run (`bun run e2e --only health --harness amp`).

What the adapter does, and why:

- **Spawn.** `amp -x --stream-json --stream-json-input -m agent-swarm --title
  "swarm task <id>" --settings-file <f> --mcp-config <f> --plugin-ready-timeout 30
  --visibility private --no-notifications --no-ide --no-color`. `XDG_CONFIG_HOME`
  points at a per-task temporary tree, so the plugin and settings live there and are
  removed at session end. The prompt is the first JSONL stdin message. `--title`
  skips Amp's own title-generation requests.
- **Model selection.** No model flag exists. `modelTier` maps to Amp's modes
  (`DEFAULT_MODEL_TIER_MAP.amp`: `low`, `medium`, `high`, `ultra`). A concrete model
  is a mode or a `provider/model` pin (`src/utils/amp-models.ts`; validated at
  send-task, agent runtime and session start). A plugin agent must name a model, so
  a mode runs its `AMP_MODE_MODELS` entry (measured 2026-10-05: `low` is GLM-5.3 Flash,
  cheapest, at `low` effort since it has no `medium`; `medium` is Claude Opus 5.5, so the
  regular tier is not cheap). Re-measure on a CLI bump. The Runtime editor defaults to `low`.
- **System prompt.** The plugin route: a generated plugin registers one agent mode
  on a concrete model and appends the swarm prompt as `instructions` (live verified).
  Amp rejects `extends` and built-in agents there; a plugin that fails to load makes
  thread creation fail with HTTP 400 on `agentMode`. The prompt is a JSON literal. AGENTS.md was not needed.
- **Reasoning effort.** The CLI has no effort flag (`--effort` is rejected). The
  plugin agent's `reasoningEffort` carries it, only for a pinned model whose
  catalog entry lists levels (`off` -> `none`).
- **Swarm MCP.** Per-task `--mcp-config` (`0600`) with the five identity headers.
  The session fails when Amp's `init` event does not list the server, or lists it
  as anything but `connected`, `connecting` or `pending`. `init` can precede the
  connection: a server that answered after 3 s was still `connecting`, so that
  passes, and a connection that never settles is not caught at startup. A refused
  connection already reads `reconnecting` (also seen live when the agent id was
  unknown to the API) and fails.
- **Tool search.** `hasToolSearch: true`, with the `system.agent.tool_discovery.amp`
  text: Amp reaches MCP tools through its own `tool_search` and `code_exec`, names
  underscored (`store_progress`). Direct exposure of the 131 swarm tools (excluding
  both) measured about 98k input tokens against about 37k, so it is not used.
- **Tokens, context and cost.** Stream usage drives `context_usage` (window unknown
  until the end). After exit, `amp threads export <id>` names the model per request
  and Amp's window; `CostData` carries `provider: "amp"`, `totalCostUsd: 0` and a
  per-model breakdown, priced from the `amp` rows (models.dev `anthropic`, `openai`,
  `google`, `fireworks-ai`). Cache-creation tokens are cache writes for Anthropic
  models and input for the rest. Subagent threads are not counted. One retry covers a
  thread killed mid-run. A failed export settles the row `unpriced`, pinned or not.
- **Steering.** `steerModes: ["queue"]`. Amp emits `result` only on stdin EOF, so
  input ends at the first top-level assistant message with no tool call and no
  unechoed queued message. A later steer returns `delivered: false`.
- **Cancel and failure.** Every stop (cancel, MCP failure, stdin failure, the exit
  watchdog) is SIGTERM then SIGKILL, plus every descendant: Amp runs shell commands in
  their own session (`setsid`), so a group kill alone leaves them as orphans of PID 1
  (`terminateProcessTree` in `src/utils/process-group.ts`). The session settles only
  after the stop finishes.
- **Credentials.** Readiness is the presence of `AMP_API_KEY`. The worker live test is
  `amp usage` (no inference, 5 second limit, clean config dir so a stored login
  cannot mask a bad key). A missing key parks the worker in the credential wait.
- **Failure path.** With MCP, an agent ends a task `failed` through `store-progress`.
  A result other than `success`, a non-zero exit or a missing result fails the task.

Not covered: installed MCP servers are not forwarded; no native resume; subagent
tokens are not in the cost; Amp's billed credits can differ from the list-price
estimate.

## DeepSeek Harness (`dsh`)

Set `HARNESS_PROVIDER=dsh` and `OPENROUTER_API_KEY` in the worker environment or
agent-scoped config. This runs DeepSeek's own harness with the same defaults as
pi: smol/regular `openrouter/deepseek/deepseek-v4.1-flash-1214`, smart
`openrouter/moonshotai/kimi-k3.1-pro`, ultra `openrouter/anthropic/claude-opus-5.6`.

Routing follows the model prefix, even when both keys are available:
`MODEL_OVERRIDE=openrouter/<model-id>` uses the bundled `llm-pi-ai` adapter with
`OPENROUTER_API_KEY`, strips only `openrouter/`, and honors `OPENROUTER_BASE_URL`
(default `https://openrouter.ai/api/v1`). The selected model is explicitly declared
so newly released IDs do not depend on the bundled catalog. For direct DeepSeek,
set `DEEPSEEK_API_KEY` and a bare `MODEL_OVERRIDE` such as `deepseek-v4-pro`;
this retains the native `llm-deepseek` route. The native Flash ID is
`deepseek-flash` (V4.1 Flash); OpenRouter uses `deepseek/deepseek-v4.1-flash`.
There is no fallback across providers when the selected route's key is missing.

The full worker image installs `@deepseek-ai/dsh@0.4.0-alpha.1` at build time
in `worker-full-base`, alongside the optional tools in `/opt/global-deps-full`.
The slim image does not include dsh: use `worker-full` or provision the pinned
package in your custom image before starting a dsh worker. Both the entrypoint
and adapter fail when the executable is absent; startup never downloads npm
packages. `DSH_BINARY` selects a trusted preinstalled executable, otherwise the
adapter finds `dsh` on PATH. Use the pinned version for its required stdin/JSON
surface.

The adapter launches `--profile headless --patch <temporary-file> --json -`,
sends the task over stdin, sets the child working directory, and applies
everything else through the profile patch. Patch files are private (`0600`) and
removed after exit or cancellation. Credential readiness accepts either environment
key; session startup requires the key matching the selected model. Readiness
does not inspect dsh's managed credential store or verify inference.

What the patch sets, and why:

- **Swarm MCP.** The headless profile does not mount dsh's MCP client, so the
  patch inserts `@deepseek-ai/dsh-mcp-client` as `agent-swarm` over
  `streamable-http` to `${MCP_BASE_URL}/mcp`, with the same per-task headers the
  other adapters send (`Authorization`, `X-Agent-ID`, `X-Source-Task-Id`,
  `X-Context-Key`, `X-Runtime-Instance-ID`). Tools appear as
  `mcp__agent-swarm__<tool>`, so `traits.hasMcp` is `true` and dsh gets the
  full worker prompt. dsh downgrades a plugin that fails to start to a
  `did not activate` warning and runs on without it; the adapter treats that
  warning as a session failure instead. Installed MCP servers (the
  `mcp-servers` catalog) are not forwarded yet.
- **Failure path.** With MCP, a dsh agent reports a blocked or impossible task
  through `store-progress` with `status: "failed"`, the same as every other
  harness; the runner's later `/finish` is a no-op on a terminal task. A turn
  that ends in anything but `completed` also exits non-zero and fails the task.
- **Sandbox.** dsh's `workspace-write` policy makes only the cwd and `/tmp`
  writable, has no setting for more roots, and refuses escalation headless, so
  a dsh agent could not write `/workspace/shared` or `/workspace/personal`. The
  patch sets `sandbox-policy` to `danger-full-access` and `approval` to `never`:
  the worker container is the sandbox, as it is for codex.
- **Reasoning effort.** `REASONING_EFFORT_OVERRIDE` (Runtime editor) becomes
  `agent-default-model.reasoningEffort`. Levels come from the catalog for the
  model: `low`/`high`/`max` on OpenRouter DeepSeek models (the adapter declares
  them on the model, since pi-ai treats a hand-declared model as
  non-reasoning), plus `off` on the direct DeepSeek API, where it is a real
  thinking toggle. `deepseek-flash` is not in the models.dev catalog, so it
  offers no effort and is unpriced.
- **Cost and context.** Each `status.step_end.usage` (one model call) becomes a
  `context_usage` snapshot (`input + cacheRead + cacheWrite + output`), and the
  summed tokens become a `CostData` record with `provider: "dsh"` and
  `totalCostUsd: 0`. The API prices it from the `dsh` pricing rows, projected
  from the models.dev `openrouter` section (`openrouter/` stripped) and the
  `deepseek` section (bare ids).
- **Model observability.** dsh's stream never names the model it called. The
  adapter logs a `{"type":"model","provider","model","reasoningEffort"}` line
  first, which the dashboard renders as a `model.selected` row. That is the
  model the swarm asked for; proving the model served needs dsh to emit it.

Still missing: live steering (`steerModes: []`) and native resume (follow-ups use
the context preamble). Developer-preview compatibility can change.

Verified against the [upstream headless documentation](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.2/packages/bundle/headless/README.md)
and the installed CLI's top-level and headless help.

## Mistral Vibe (`vibe`)

`VibeAdapter` (`src/providers/vibe-adapter.ts`) runs `vibe-acp` on the shared ACP
client with a fresh `VIBE_HOME` per session. Operator guide:
[Provider Auth: Mistral Vibe](/docs/guides/provider-auth/vibe).

- **Steering.** `steerModes: ["steer"]`, measured against vibe-acp 3.2.9
  (`src/providers/vibe-steering.ts`). vibe-acp refuses a second `session/prompt`
  while a turn runs (-31010), so the message goes through Vibe's hooks. Each
  `VIBE_HOME` gets a `hooks.toml` with a `post_llm` and a `post_agent` hook,
  both `match = "main"`, a private inbox directory and the hook script. The
  command is `bun --no-env-file --no-install --config=/dev/null <script> <inbox>`;
  both worker images ship `/usr/local/bin/bun`, so it runs in the full and the
  slim image.
  - `post_llm` fires after each model response. Its `deny` with the messages as
    `reason` makes Vibe **discard that response**: its text has already streamed
    into the session log and the task's output text, but its tool calls never
    run, and Vibe calls the model again with the messages as a user message.
    Vibe's usage leaves out the tokens of the discarded response, so the task's
    token counts and cost are low by one response per delivery.
  - `post_agent` fires as the turn ends. Its `deny` discards that last response
    in the same way, tokens included, and the turn continues.
  - A `post_tool` hook cannot carry a message: Vibe calls swarm MCP tools inside
    `run_typescript`, and the hook's text is lost for those calls.
  - Messages waiting together go in one delivery, in arrival order. The two
    hooks share Vibe's 3 retries per turn, and a fourth `deny` is silently
    dropped, so the hook stops after 3 deliveries; a later message waits and is
    promoted when the session ends. A swarm task is one turn.
  - A subagent never takes a message: `match = "main"` keeps the hooks off
    subagents, and the script also exits on a `parent_session_id`.
  - **Claim.** The hook takes nothing by itself. It asks the worker over
    `worker.sock` in the inbox, and the worker first claims each message with
    `POST /api/steering-messages/{id}/delivered`. The API moves the row from
    `pending` to `delivered` or promotes it when the task ends, never both, so a
    message goes either to this session or to a follow-up task. A refused message
    is dropped from the inbox. When the API does not answer within 3 seconds, the
    message stays there for the next hook run.
  - **Delivered** needs proof that the model received the message. A `deny` is
    none: when another `post_llm` or `post_agent` hook has spent the 3 retries,
    Vibe shows our notice, drops the text and acts on the response it has. Vibe's
    transcript (`transcript_path` in the hook payload) records the text as retry
    feedback only when it makes the retry, before it calls the model again. The
    next hook run, which follows the next model response, looks for the text in
    what the transcript gained since the delivery. Found: delivered. Not found, or
    the session ended first: undeliverable. The API then promotes the claimed row,
    because the callback names the row's task. The ACP stream is not usable
    evidence: vibe-acp sends no `user_message_chunk` for a hook's message, and a
    response Vibe kept can call `run_typescript` without a `tool_call` update.
  - `config.toml` sets `experimental_target_runtime = false`. Vibe can otherwise
    turn its target runtime on by remote rollout, and its transcript is not the
    one measured, so a delivered message would be promoted too.
  - A broken or slow hook never fails the task: the hooks are not `strict`, so a
    failure or the 5 second timeout leaves the response as it was. A session
    whose hook cannot be installed (no `bun`) refuses steering instead.
  - A `deny` on the last model call a turn has fails the turn. Vibe allows 1000
    calls when the client sets no `max_turns`, and the swarm sets none, so the
    hook counts the calls and stops delivering from call 990; a later message is
    promoted. A hook that cannot read or save its counts delivers nothing. If the
    adapter ever sets `max_turns`, `VIBE_STEER_CALL_LIMIT` must follow it.
- **Resume.** None: `canResume` false.

## Cursor (`cursor`)

Set `HARNESS_PROVIDER=cursor` and `CURSOR_API_KEY` (a Cursor user or
service-account key; Team Admin keys do not work). The adapter runs
`@cursor/sdk` (pinned `1.6.1`) in-process: `Agent.create` with the local
runtime on the task's cwd, then one `agent.send` per run. The agent loop and
its file and shell tools run in the worker; inference always runs on Cursor's
hosted models and bills the key's Cursor plan.

- **Models.** `model` is a bare Cursor model id from `Cursor.models.list()`
  (account-specific, so the swarm does not validate it against the catalog).
  Tiers: smol `gpt-5.6-luna`, regular `claude-sonnet-5-6`, smart
  `claude-opus-5-6`, ultra `claude-fable-5-2`. Aliases (`sonnet-4.6`) resolve
  through the live model list.
- **Reasoning effort.** Each Cursor model names its own effort parameter
  (`reasoning`, `reasoning_effort` or `effort`) and values. The adapter writes
  the level into that parameter of `model.params` (`off` becomes `none`, or
  `thinking=false` on models with only a thinking toggle; `xhigh` becomes
  `extra-high` where the model spells it so). A level the model does not list
  is not sent, and `appliedReasoningEffort` reports `null`. The offered levels
  come from the vendor's catalog row (`cursorCatalogRef`).
- **System prompt.** Cursor enables `systemPrompt` per account. Ours is not
  enabled: the first send fails with `unknown option '--system-prompt'`. So by
  default the swarm prompt rides at the top of the first user message, inside
  `<system_instructions>` (the `system.agent.cursor.first_message` prompt
  template), on top of Cursor's own system prompt. With
  `CURSOR_NATIVE_SYSTEM_PROMPT=true` the adapter passes `systemPrompt` and, if
  Cursor rejects it with that error, rebuilds the agent and falls back to the
  first-message path in the same session.
- **Swarm MCP.** `mcpServers["agent-swarm"]` over `http` to
  `${MCP_BASE_URL}/mcp` with the per-task headers (`Authorization`,
  `X-Agent-ID`, `X-Source-Task-Id`, `X-Context-Key`, `X-Runtime-Instance-ID`).
  Cursor reports every MCP call as tool `mcp`; the adapter and the dashboard
  name it `mcp__agent-swarm__<tool>`.
- **Steering.** `steer` calls `run.steer()` on the live run. When the SDK
  answers `revert_to_followup`, or the mode is `queue`, the message starts the
  next run on the same agent once the current run finishes.
- **Cancel.** `abort()` calls `run.cancel()`, which stops in-flight tools.
- **Sandbox.** `sandboxOptions.enabled: false`: the worker container is the
  sandbox, as for codex and dsh.
- **Cost and context.** Usage arrives once per run, summed over its model
  calls; there is no per-call figure, and `agent.getUsage()` (billed cents)
  answers `feature_unavailable` for local agents. `CostData` carries the
  tokens (`provider: "cursor"`, `totalCostUsd: 0`) and the API prices them from
  the `cursor` rows, projected from the vendor sections. Cursor's
  `inputTokens` includes cache reads and writes, so the adapter subtracts both
  (clamped to zero) to report fresh input separately. The
  context snapshot is the run's per-call average, tagged `peak-proxy`.
- **State.** Each session uses a throwaway `JsonlLocalAgentStore` under a temp
  dir; no conversation outlives the task (`canResume` is false).
- **Image.** The compiled worker binary carries the SDK's JS. `worker-full`
  installs the SDK's platform package in `/opt/cursor-sdk` and points
  `CURSOR_RIPGREP_PATH` and `CURSOR_TREE_SITTER_VENDOR_DIR` at it. Without
  them shell-command analysis degrades (a warning, not a failure).

Verified against a real key on 2026-10-05: a task that completes through
`store-progress`, a tier and a concrete-model override, a mid-run steer, a
mid-run cancel, and a bogus-key negative control.

## Claude transport selection

`CLAUDE_TRANSPORT=cli|sdk` selects execution inside `ClaudeAdapter`. Unset is `sdk`.
Unset stays on `cli` where the SDK cannot run (`canUseClaudeSdk` in `src/utils/claude-transport.ts`): an effective bridge, a `CLAUDE_BINARY` not named `claude`, or arguments the SDK controls.
The worker reports the transport it uses without a config row in `cred_status.claudeTransport`, because the API cannot see its container env or arguments.
The SDK uses the installed Claude executable with pinned SDK `0.3.266`.
Both transports share configuration, credentials, normalized events, and adapter-owned summaries.
Both transports remove the legacy `AGENT_SWARM_CLAUDE_OAUTH_TOKEN` mirror from the Claude child environment.
Adapter-owned summaries retain their selected credentials outside that child.
Claude filters its standard OAuth variable from command hooks, but retains API keys. Only enable trusted project hooks.
The worker persists `providerMeta.transport` on session initialization.

The runtime endpoint accepts `claude: { transport: "cli" | "sdk" | null }`.
Omission preserves the agent's transport override. `null` deletes the override and restores inheritance.
The dashboard shows the inherited effective value and preserves Claude settings when another harness hides the selector.

Resolve transport from each session's fresh configuration, including repository scope when available.
Do not export scoped transport values into `process.env` at boot or during reload.
That would retain an override after its configuration row was deleted.
In-flight sessions retain their original transport.

Reject SDK selection when a supported, direct, or legacy bridge is effective.
Preserve the bridge flag's existing fallback without OAuth credentials.
Custom executable prefixes must speak the SDK protocol. Never silently remove their arguments.
Swarm context preambles remain the continuation mechanism. Native SDK resume stays disabled.

### Claude session end with live background work

A Claude session ends when the adapter closes Claude's input after a `result`: the SDK closes its input queue, and the CLI stream-json path calls `closeStdin()`.
Neither transport closes input on a result while the latest `system/background_tasks_changed` set holds a non-ambient task (`run_in_background` Bash or a backgrounded subagent).
`ClaudeBackgroundKeepalive.holdInputForBackgroundWork` makes that call for both.
The session stays open, Claude takes the `task_notification` turn, and the first result after the set empties closes input and finalizes the task.

Keep input open on purpose. Claude Code's background-wait ceiling (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`, default 600000, `0` waits indefinitely) only counts after its input closes.
When it expires, Claude Code stops live subagents (`task_updated` status `killed`) and exits on the stale result.
Background Bash shells are exempt from that stop; subagents are not.
Verified against Claude Code 2.1.301 with a 5s ceiling: closed input killed a background subagent 5s later, and held input let it finish and take its notification turn.

The hold is bounded by `BACKGROUND_KEEPALIVE_MAX_IDLE_MS` (2h) of session silence, the same cap as the heartbeat keepalive.
At the cap the adapter closes input, and Claude Code's own ceiling then winds the background work down.
The `-p` CLI path, used for Claude Code below the queue-steering version, has no stdin to hold.

## Harness session env: telemetry tag

`spawnProviderProcess` builds `ProviderSessionConfig.env` with `withHarnessTelemetryEnv(freshEnv)`. It sets `DESPLEGA_TELEMETRY_ENV=test` when the resolved env has no non-blank value, and keeps an explicit one. It returns a copy: the runner's `process.env` and the runner's own telemetry keep their environment.

An API an agent boots from its shell (`bun run start:http`, `bun src/http.ts`) is a throwaway QA boot, so it reports `test`, not `production`. That holds for a customer's agents too. An API started outside a harness session is untouched.

The tag reaches the agent's shell only where the adapter hands `config.env` to the process that runs commands: claude (CLI and SDK), codex, amp, dsh. pi, cursor and opencode run commands with the runner's `process.env`. grok and the ACP targets pass an env allowlist that does not include the key. devin and claude-managed run remotely. A new adapter should pass `config.env` to its command runner.

## `HARNESS_PROVIDER` resolution + live re-assignment

Workers resolve their effective harness provider on each poll iteration, with this precedence (highest first):

1. **swarm_config** `HARNESS_PROVIDER` (scope precedence: repo > agent > global)
2. **`process.env.HARNESS_PROVIDER`** (container env)
3. **Credential-aware default**: `"pi"` when `OPENROUTER_API_KEY` is set and neither `ANTHROPIC_API_KEY` nor `CLAUDE_CODE_OAUTH_TOKEN` is set; otherwise `"claude"`.

Operators flip a worker's provider in either of two ways:

- `PUT /api/config` with `{ scope: "agent", scopeId: <agentId>, key: "HARNESS_PROVIDER", value: "<provider>" }`
- `PATCH /api/agents/{id}/harness-provider` (also writes the swarm_config row + updates the `agents.harness_provider` column for dashboards)

The worker reconciles within ~10s (one poll cycle). In-flight task sessions stay on the old adapter; new spawns pick up the new one. Failures during swap (invalid value, adapter init error) log and stay on the current provider — never wedge the worker. Implementation: `src/utils/harness-provider.ts` + the `lastHarnessReconcileAt` block in `src/commands/runner.ts`'s poll loop.

Invalid `HARNESS_PROVIDER` values are rejected at write time (HTTP 400 from `PUT /api/config` or the MCP `set-config` tool) — see `validateConfigValue` in `src/be/swarm-config-guard.ts`.

### ACP target configuration

The dashboard runtime editor is the preferred configuration path. Selecting ACP on a non-ACP agent starts with the OpenCode preset; an older ACP agent with no `ACP_TARGET` row remains `custom` for backward compatibility. The editor writes the harness, model, and ACP target fields in one `PATCH /api/agents/{id}/runtime` transaction.

Every built-in ACP target forwards `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` when set. To forward these variables to a custom target, list them in `ACP_TARGET_ENV_KEYS`.

OpenCode runs `opencode acp`. Before the first prompt, the adapter applies `MODEL_OVERRIDE` through ACP's advertised `model` config option. It also injects the model into `OPENCODE_CONFIG_CONTENT` before spawn, because the process environment cannot be changed after `session/new`; that startup value is the fallback when the target omits or rejects the protocol option. Missing or rejected options are logged and do not fail the session.

Gemini runs `gemini --acp`. Gemini CLI 0.74.1 advertises no ACP `model` config option (its `session/new` returns `models` and `modes` only), so `MODEL_OVERRIDE` reaches it as `GEMINI_MODEL` at spawn. Before spawn, the adapter writes the system prompt to a fresh `mkdtemp` directory outside the task `cwd` and sets `GEMINI_SYSTEM_MD` to that file; an empty prompt keeps Gemini's built-in one. The preset sets `GEMINI_CLI_TRUST_WORKSPACE=true` and uses the environment allowlist in `src/providers/acp-target-catalog.ts`. The full worker image pins the CLI with `GEMINI_CLI_VERSION` in `Dockerfile.worker`.

Copilot runs `copilot --acp` (GitHub Copilot CLI, baked pinned into `worker-full-base` via `COPILOT_CLI_VERSION`; the runner fails an affected task with an install hint when the binary is missing). Copilot's `session/new` advertises `mode`, `model` and `allow_all` config options (1.0.122 and 1.0.123), so the adapter applies `MODEL_OVERRIDE` through the ACP `model` option before the first prompt; it also sets `COPILOT_MODEL` before spawn as the fallback when the option is missing or rejects the id. The env allowlist is `COPILOT_GITHUB_TOKEN`, the `COPILOT_PROVIDER_*` BYOK keys, `COPILOT_HOME`, `COPILOT_MODEL`, `GH_HOST`, and proxy vars; `GITHUB_TOKEN`/`GH_TOKEN` are deliberately not forwarded. `COPILOT_AUTO_UPDATE=false` is forced. BYOK with a model Copilot does not know needs `COPILOT_PROVIDER_MAX_PROMPT_TOKENS` set to the real window: the first turn is about 150k tokens of tool definitions, and the default budget rejects it. The CLI has no system-prompt flag: the adapter writes the prompt to `.github/instructions/agent-swarm.instructions.md` under a per-task tmp dir and prepends that dir to `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` (verified on 1.0.124: extra dirs load `.github/instructions/*.instructions.md`, not `AGENTS.md`). No file in the task cwd is touched; `cleanupSystemPromptArtifact` removes the dir when the session ends or fails to start.

Qwen Code runs `qwen --acp --auth-type <QWEN_AUTH_TYPE, default openai>` (baked pinned via `QWEN_CODE_VERSION`). A fresh worker has no `~/.qwen/settings.json`, and without an auth type the CLI waits for an interactive `/auth`, so the preset always passes one; `qwen-oauth` is rejected because it needs a browser. The default `openai` type reads `OPENAI_API_KEY` and `OPENAI_BASE_URL` (unset means DashScope, not OpenAI). `MODEL_OVERRIDE` goes on argv as `--model`; the ACP `model` option is skipped because it wants a `<id>(<authType>)` value. Like Gemini, the system prompt goes to a `mkdtemp` file outside the task `cwd` and `QWEN_SYSTEM_MD` points at it (this replaces Qwen's built-in prompt); the file is removed when the session ends. Qwen loads the swarm MCP tools lazily, through its tool search.

Kiro runs `kiro-cli acp` (baked pinned via `KIRO_CLI_VERSION` with SHA-256 pins; since 3.0.0 the tarball ships only `kiro-cli`, and that is the one binary installed). Auth is `KIRO_API_KEY`, which only paid Kiro plans can create. Without it, 3.0.0 still answers `initialize`, then rejects `session/new` with JSON-RPC error `-32000` "Authentication required. Not logged in. Set the KIRO_API_KEY environment variable or run `kiro-cli login` first.", so the task fails with `ACP target failed during startup`. Releases before 3.0.0 exited before `initialize` with "You are not logged in". `kiro-cli acp` defaults to the v2 agent engine; the preset does not pass `--agent-engine`. 2.29.1 advertised no ACP config options, so `MODEL_OVERRIDE` goes on argv as `--model`. Kiro takes its prompt from a Kiro agent config, so the swarm system prompt is not injected (same as OpenCode).

Goose runs `goose acp` (baked pinned via `GOOSE_VERSION` with SHA-256 pins). Set `GOOSE_PROVIDER` and that provider's key; the preset forces `GOOSE_DISABLE_KEYRING=1` (no Secret Service in a worker). `MODEL_OVERRIDE` uses the advertised ACP `model` option, with `GOOSE_MODEL` as the startup fallback. The system prompt goes to a `mkdtemp` file referenced by `GOOSE_MOIM_MESSAGE_FILE`, which Goose injects into each turn's context; no `.goosehints` is written into the repo. Goose sends every MCP tool to the model, so OpenAI-API providers reject the swarm's tool list (more than 128 tools); use a provider without that cap.

OpenClaw and Hermes are not presets. `openclaw acp` is a bridge to a running OpenClaw Gateway, rejects per-session `mcpServers` (so it cannot receive the swarm MCP server), and needs Node 24.16+. Hermes Agent has no installable package (upstream refuses wheel and sdist builds; the only Linux install is a git-checkout installer that brings its own Python, Node and ffmpeg, about 2.8 GB), and its ACP server takes the model only from `config.yaml`. Both still work as custom targets on an image that installs them.

Custom targets use `ACP_TARGET_COMMAND` plus JSON-array `ACP_TARGET_ARGS`. `ACP_TARGET_ENV_KEYS` is a JSON array of environment/config keys explicitly allowed into the child process; the adapter never forwards the complete resolved environment. `ACP_MODEL_ENV_KEY` optionally maps `MODEL_OVERRIDE` into a target-specific environment variable as its model fallback. `ACP_CONFIG_OPTIONS` is a JSON object of additional string or boolean ACP option values.

All projected config-option strings pass through `scrubSecrets` before the adapter emits session metadata, including grouped choices. Boolean values and non-secret model IDs and descriptions retain their values. This protects both credential-status persistence and the diagnostic mirror.

After `session/prompt` completes, the adapter persists a bounded, scrubbed `custom` raw-log entry named `acp_prompt_response`. Its `data` contains `sessionId`, `stopReason`, `usage` (`null` when absent), and `_meta` when supplied. Token classes from the optional prompt usage map directly into `CostData`; missing counters remain `undefined` at the adapter boundary. The session-cost API and DB coalesce missing input/output/cache counters to zero, so persisted costs and UI displays cannot distinguish absent usage from measured zero. The raw diagnostic retains that distinction. Context `usage_update` totals do not substitute for billing tokens. No ACP pricing identity is inferred from the target or requested model.

The latest sanitized `configOptions` advertised by a target are stored in the agent's credential-status telemetry and shown read-only in the dashboard. No report means no ACP session has reported options yet; an empty list means a session explicitly advertised none.

The `docker-entrypoint.sh` swarm_config-fetch step explicitly **skips** `HARNESS_PROVIDER` when exporting config to env. Baking it would shadow swarm_config deletes with the stale value persisted in `process.env`.

**Canonical conceptual reference:** [docs-site/.../guides/harness-providers.mdx](../docs-site/content/docs/(documentation)/guides/harness-providers.mdx). That guide is the source of truth for how the `ProviderAdapter` interface, the runner's poll→spawn→events→finish flow, system-prompt composition, entrypoint credential restoration, and OAuth flows fit together. Read it before non-trivial work.

## Tool-result handling (isError propagation)

MCP tools return `isError` on the wire `CallToolResult` (see [runbooks/mcp-tool-results.md](./mcp-tool-results.md) for the full server-side contract). Adapters that wrap the MCP client for an in-process agent library must propagate that flag explicitly rather than assuming a resolved call means success.

**pi**: `mcpToolsToDefinitions` in `src/providers/pi-mono-adapter.ts` calls `mcpClient.callTool(...)` and gets the raw result back. pi-agent-core derives a tool call's error flag from whether the wrapped `execute()` **throws** — not from any field on a resolved return value. The adapter therefore checks `result.isError` and `throw`s (rather than returning) when it's true; without that, a failed script/tool call would resolve normally and pi-agent-core would report it to the model as a success.

On success the pi wrapper also returns the server's `structuredContent` next to the text, and sets `outputSchema` from `tools/list`. pi never sends `structuredContent` to the model; codemode scripts receive it instead of text. pi does not validate `outputSchema`, so our loose `z.looseObject` schemas pass as plain JSON Schema.

**pi installed MCP servers** go through pi's MCP extension, not our client: the adapter maps them with `toPiMcpServers` and the swarm hook registers them on `session_start`. The adapter must call `session.bindExtensions({})`, since the SDK never emits `session_start` by itself. Keep the replaced `loadConfig` so pi never reads `mcp.json` files, and keep escaping resolved values with `escapePiConfigValue`.

**pi extension text for the model** goes through `sendNudge` (`pi.sendMessage`) in `src/providers/pi-mono-extension.ts`. pi runs extensions in-process and never feeds their stdout to the model, so a `console.log` there only reaches the worker log. `{ block, reason }` from `tool_call` also reaches the model. `context` fires before every LLM call; post-compaction text belongs on `session_compact`.

**pi tool deferral** (`PI_TOOL_DEFERRAL`, default on): non-core swarm tools and installed MCP servers get `exposure: "deferred"` and the session adds pi's `tool_search`. The adapter's `traits` getter reads the same flag for `hasToolSearch`, so the prompt and the session agree. Keep both reads on `process.env`. Rollback: `PI_TOOL_DEFERRAL=false`.

**pi codemode** (`PI_CODEMODE`, default off): adds `createCodemodeExtension({ mode: "on", models })` (`models` follows `PI_CODEMODE_MODELS`, default off, only with codemode on; the usage of a script's `models.*` calls reaches `getSessionStats()` cost, proven in `src/tests/providers/pi-cost.test.ts`), wrapped by `createBoundedCodemodeExtension` (120 s per-script deadline, 32 nested calls, 4 concurrent), and `+codemode` on every pi session. Never switch to `mode: "only"`: lifecycle tools must stay directly callable.

## Stop after the task closes

After a successful closing call (`store-progress` with status `completed` or `failed`, or `defer-task`) on the session's own task, the model turn that follows only restates the stored output. The harnesses below stop the session at that point, as a normal completion: exit code 0, cost report, session-end work. The rule (`isTaskClosingCall`, `swarmToolSucceeded`) is in `src/utils/task-close.ts`. `store-progress` takes `taskId` as optional, so a call without it counts as the session's own task.

| Provider | Where | How it knows the call succeeded | Next model request |
|---|---|---|---|
| `claude` | `PostToolUse` in `src/hooks/hook.ts` prints `{"continue": false}` | `success: true` in the tool result | not sent |
| `codex` | `item.completed` in `src/providers/codex-adapter.ts` sends `turn/interrupt` | `success: true` in the MCP result | sent, then cancelled |
| `pi` | `tool_execution_end` in `src/providers/pi-mono-adapter.ts` calls `stopSession()` | the tool result is not an error | not sent |
| `opencode` | `session.tool.success` in `src/providers/opencode-adapter.ts`, then `interrupt` after the step reports its usage | `metadata.toolCalls[].status === "completed"` | sent, then cancelled |
| `cursor`, `grok` on a Grok Build plan | `onDelta` in `src/providers/cursor-adapter.ts` calls `run.cancel()` at the `model-call-completed` that follows the closing call | `isError: false` in the MCP result (the SDK drops `structuredContent`) | not sent |

Facts that the live tests found (2026-12-11), keep them in mind for a new harness:

- Codex 0.177.1 ignores `continue: false` from a `PostToolUse` hook for an MCP tool. Its hook names the tool `mcp__agent_swarm__store_progress` (underscores).
- OpenCode reaches swarm tools through its `execute` tool, and a refused swarm call arrives as `session.tool.success` with an error text. Only `metadata.toolCalls[].status` tells the two apart.
- OpenCode reports token usage when a step ends. A stop before that loses the tokens of the step and gives a cost row with zero turns.
- `@cursor/sdk` 1.6.1 keeps the usage of a cancelled run, but only for model calls that completed. A cancel at the tool result loses the closing call (9,722 of 19,605 tokens reported, 2026-12-22). It also acks a steer as `complete_delivered` after the cancel, so the adapter reports that message undelivered.
- pi emits `session_shutdown` only from its own runtime, not from `AgentSession.dispose()`. The adapter emits it at session end (`runSessionEnd`), so the handler in `src/providers/pi-mono-extension.ts` runs: final context usage, profile sync, session summary, close. A runner abort (`abort()`) skips that work, because the runner reports an error when a session does not settle soon after its abort. The adapter's own stop uses `stopSession()`, which is not a runner abort.
- A stop on a refused close ends the session with the task still open. Test a new harness with a task that has an `outputSchema` and a first close that does not match it.

The other providers (`amp`, `antigravity`, `dsh`, `acp`, `claude-managed`, `grok` on an API key, `fx`, `devin`) keep the runner backstop: `reconcileActiveTasks` aborts a session whose task is terminal, at most `RUNNER_TASK_RECONCILE_INTERVAL_MS` (30 s) later. pi with `PI_CODEMODE` on and OpenCode with direct tool calls are not covered either.

## Native tool interception

Every harness reports its own built-in tool calls (bash, read, write, edit) to `POST /api/tool-hooks`, so an extension with `toolSources: ["native"]` can observe, block and rewrite them. The shared client is `src/hooks/native-tool-hooks.ts`; each harness only maps its event to a `NativeCall` and applies the decision. Server side: `src/http/tool-hooks.ts` and [runbooks/extensions.md § Native tool calls](./extensions.md#native-tool-calls).

| Harness | Where | Block | Rewrite |
| --- | --- | --- | --- |
| `claude` | `PreToolUse` and `PostToolUse` in `src/hooks/hook.ts` | exit 2, reason on stderr | `hookSpecificOutput.updatedInput` with `permissionDecision: "allow"` |
| `codex` | `PreToolUse` and `PostToolUse` in `src/hooks/codex-hook.ts` (image matcher `^(Bash\|apply_patch)$`) | exit 2, reason on stderr | `updatedInput` for `Bash` and `apply_patch` (verified on codex-cli 0.169.0); a rewrite of any other tool fails closed as a block whose reason carries the rewritten args |
| `pi` | `tool_call` and `tool_result` in `src/providers/pi-mono-extension.ts` | `{ block: true, reason }` | mutate `event.input` in place |
| `opencode` | `execute.before` and `execute.after` in `src/providers/opencode-swarm-plugin.ts` | throw | assign `event.input` |

Rules every shim keeps:

- Fail open. API down, a 2 s timeout or a non-2xx answer lets the call run.
- Skip the round trip while no enabled extension takes native calls: `GET /api/tool-hooks/status` is cached 30 s (memory, plus a file under the temp dir for the per-process claude and codex hooks), and a failed read is cached 10 s. An extension enabled or disabled takes effect within 30 s.
- Scrub args with `scrubObject` before sending. Swarm MCP tools (`mcp__*` on claude and codex, `<server>_*` on opencode, anything outside pi's built-ins) are not native: they reach extensions through the MCP path.
- Canonical names are `bash`, `read`, `write`, `edit`; every other tool keeps its lowercased harness name (`shell` is `bash`). Claude's `file_path` is `path` in canonical args and maps back on a rewrite.
- A claude or codex `PostToolUse` runs in a new process, so `durationMs` is 0 there; pi and opencode measure it.
- Order: cancellation, PR guards, loop and poll checks run first and win. The extension sees the call last.

## Request composition hooks

Pi and OpenCode post an exact `harness-hook` request composition manifest from the request they are about to send. The shared measurement and reporter live in `src/providers/request-composition-hook.ts`; the server merges the manifest and calibrates the token ratio (see the cost-and-context guide, section "Request composition and cache-hit ratio").

| Provider | Hook | Usage that triggers the post | Notes |
|---|---|---|---|
| `pi` | `before_provider_request` in `pi-mono-extension.ts` (reads `event.payload`, returns `undefined` so the payload is unchanged) | next assistant `message_end` (`input + cacheRead + cacheWrite`) | Tool-less requests (compaction summaries) are skipped. Tool groups come from `pi.getAllTools()` namespaces. Do not register `context_with_system`. |
| `opencode` | the plugin's `context` hook, after the lead's concurrent-context push (`onContext` option) | next `session.step.ended` (`input + cache.read + cache.write`) | Fires on every primary call. Events from other session ids (subagents) are ignored. Tool groups come from the `<server>_` prefix. |

Both post only when the system prompt or tool set changed, and only with a `runnerSessionId` (`ProviderSessionConfig`), which keys the manifest to the worker's own. A failed POST is logged and dropped.

## Live task steering

`ProviderSession.deliverSteering?(delivery: SteerDelivery): Promise<SteerDeliveryResult>` is the optional live-input seam. `ProviderTraits.steerModes` advertises the modes an adapter can provide; an absent field means `[]`.

| Provider | `steer` | `queue` | Delivery behavior |
|---|---|---|---|
| `pi` | Native `agentSession.steer()` | Native `agentSession.followUp()` | Richest semantics; both modes preserve the session. |
| `claude-managed` | Yes | Yes | Sends ordered `user.message` events to the managed session. |
| `opencode` | Lossy: SDK abort, then `promptAsync` | Native `promptAsync` | Interrupt discards the in-flight turn before re-prompting; queue is the zero-loss path. |
| `devin` | No | Yes | `sendMessage` accepts a working session but does not guarantee interruption, so the adapter always reports `mode: "queue"`. |
| `claude` CLI | No | Conditional | Queue only; version gate below. |
| `claude` SDK | `query.interrupt()`, then redirect | Yes | Keeps the same task/session and queued input; both modes honor the explicit disable switch. |
| `codex` | Native `turn/steer` | Adapter queue | The per-task app-server receives steering over JSON-RPC. `steer` interrupts the active turn. `queue` starts after that turn ends. See below. |
| `fx` | Native `_meta.fx.steer` prompt | No | A second `session/prompt` with `_meta.fx.steer: true`, absorbed at the next tool boundary without cancelling. Only `_meta.fx.steering: "absorbed"` counts as delivered; anything else is undeliverable and is promoted to a follow-up. Advertises `["steer"]`. |
| `vibe` | Hook `deny` | No | vibe-acp refuses a second `session/prompt` mid-turn (-31010). A `post_llm` or `post_agent` hook in the session's `VIBE_HOME` hands waiting messages to Vibe as one user message; a delivery discards the response the model just gave and its tool calls. At most 3 deliveries per turn. Advertises `["steer"]`. See [Mistral Vibe](#mistral-vibe-vibe). |
| `acp` | No | No | ACP has one in-flight `session/prompt` and no queue primitive; `session/cancel` is a full abort, not an interrupt. Advertises `[]`. |

The server-side `PROVIDER_STEER_CAPABILITIES` map in `src/types.ts` must deep-equal each adapter's `traits.steerModes ?? []`. `src/tests/provider-steering-capabilities.test.ts` iterates the canonical `ProviderNameSchema` list through `createProviderAdapter()` and names the offending provider on drift. Adding a provider requires updating the schema, factory, adapter traits, and capability map together.

Steering is enabled by default; `STEERING_ENABLED=false|0` is the global opt-out (set it on the API server and worker containers). While off, new steering requests are rejected, steering MCP/UI surfaces are removed, and worker delivery polling is skipped. Existing read-only message history, in-flight worker delivery callbacks, and terminal-status promotion remain available so pre-existing rows can be inspected and drain to a terminal state.

### Claude SDK interrupt-and-redirect

The static Claude trait remains queue-only, the CLI default. Task reads and
steering admission add `steer` when the task's recorded `providerMeta.transport`
is `sdk`; they do not resolve a newly edited agent configuration for a live task.
Until initialization records transport, Claude requests retain queue-only admission.

`ClaudeSdkSession` serializes delivery operations and reserves pending work
before awaiting control responses. Redirect waits for both `query.interrupt()`
and the interrupted result, then writes the unchanged steering envelope.
Queued messages survive the interrupt and are never resent. Input UUIDs and
result UUID lists keep the session open for unanswered input. A result that
echoes only `user_message_uuid` answers every input enqueued through that id,
because the id is the last message merged into the turn. Older executables
without UUID echoes keep the `queued_turn_count` fallback.
Cancellation closes input immediately and wins over pending deliveries.

An interrupt failure or a 10-second redirect deadline returns undeliverable;
the existing runner promotes the message. Report retries reuse its cached
outcome. Only `accept-steer` marks the Swarm message handled. Costs, context,
transcript, background heartbeat and final summary remain session-owned.
See the [operator guide](/docs/guides/harness-providers#claude-sdk-redirect).

Opt-in live verification (real model calls; isolated API and worker):
`RUN_CLAUDE_SDK_REDIRECT=1 bun scripts/probe-claude-sdk-redirect.ts`.
Supply worker credentials in the environment; API-key, OAuth, and configured
Anthropic-compatible gateway routes are accepted. `CLAUDE_SDK_LIFECYCLE_BINARY`
selects the executable, and `CLAUDE_SDK_REDIRECT_RESULT` optionally saves scrubbed
JSON evidence. The probe bounds the worker to three minutes, runs an active
Bash tool with a child, submits queue and redirect together, checks process
exit and distinct output files, matches real `accept-steer` calls to handled
message IDs, and verifies same-session completion with persisted token usage.

### Claude queue-steering gate

These version checks apply to the CLI transport.
The SDK always uses streaming input and enables queued delivery unless `CLAUDE_QUEUE_STEERING` explicitly disables it.
The SDK rejects bridge selection before starting a session.

Claude's queued steering needs `--input-format stream-json`. That input mode is mutually exclusive with the long-standing `-p <prompt>` invocation, so enabling it changes startup for every Claude task, including tasks that are never steered.

With `CLAUDE_QUEUE_STEERING` unset, the adapter enables stream-json input only when the effective Claude binary:

1. reports Claude Code `>= 2.1.205` from `--version`, and
2. is the stock binary rather than the claude-bridge/tmux wrapper path.

`CLAUDE_QUEUE_STEERING=0|false|off|no` forces the feature off. It keeps `-p` only with `CLAUDE_TRANSPORT=cli`; it does not switch an unset transport back to `cli`. `CLAUDE_QUEUE_STEERING=1|true|on|yes` is an operator force-on override and skips the automatic version/wrapper decision. Invalid or empty values behave like unset.

When disabled, the adapter keeps `-p <prompt>` and the live session exposes no `deliverSteering`; an undeliverable message is promoted to a follow-up task. The provider trait remains queue-capable because the stock, supported Claude runtime implements that mode; the per-session gate is an operational availability check.

### Codex app-server delivery

Production Codex sessions start a fresh `codex app-server` inside the existing isolated per-task runner. The parent adapter and task runner keep their JSONL control channel open. The task runner uses JSON-RPC with the app-server.

- Session system instructions go in `thread/start.developerInstructions`. Never inject them into the task repository's `AGENTS.md` or `CLAUDE.md`. Before startup, `recoverLegacyCodexAgentsMd` strips stale blocks and restores swapped symlinks from older versions' out-of-repo records, preserving in-tree edits without reading or writing out-of-tree targets. New sessions leave repository instruction files and symlinks unchanged.
- Codex supplies built-in web search terms on `item/completed`. The tool-loop guard compares the completed query and any additional queries in the batch. Other tools enter the guard on `item/started`.
- `steer` sends native `turn/steer`. Codex adds the input to the active turn.
- `queue` stores the message in the adapter. Delivery succeeds only after Codex accepts the next native turn.
- If the session ends before that turn starts, delivery fails and the pending message remains eligible for follow-up promotion.
- Queue acknowledgements do not block cancellation or polling other tasks.
- A message accepted before app-server readiness remains pending until the connection is ready.
- `abort()` sends the native turn interrupt request. If it cannot complete within the bounded grace period, the runner terminates the task process group.

The adapter creates no shared app-server daemon and never resumes a native Codex thread. Task continuity still uses the swarm context preamble.

The adapter starts each thread with `ephemeral: false`. Do not switch it back to `true`: codex's `spawn_agent` tool forks the parent thread's context (`fork_context`) by reading the parent rollout, and an ephemeral thread has none, so every such spawn fails with `collab spawn failed: ... no rollout found for thread id` (the code-quality skill's confirming-agent spawn hit this). Rollouts land in `$CODEX_HOME/sessions` (default `~/.codex/sessions`). Nothing resumes them, so `pruneCodexRollouts` (`src/providers/codex-rollouts.ts`) deletes those older than 7 days when a session starts.

### Codex hook delivery for legacy exec sessions

`src/hooks/codex-hook.ts` remains for legacy `codex exec` sessions. The worker image registers it for `SessionStart`, `PostToolUse`, and `Stop` through `/etc/codex/requirements.toml`. It polls pending steering messages, marks each row delivered, then injects the rendered envelope through hook output.

App-server sessions set `SWARM_CODEX_APP_SERVER=1`. The hook exits before polling in that mode. This prevents a hook and the worker from delivering the same message. `PreToolUse` carries no steering because Codex drops its `additionalContext`. The image registers it for `Bash` and `apply_patch` calls. It runs the PR body leak guard (`src/hooks/pr-body-guard.ts`), which runs in every session mode and blocks `gh pr create|edit` on a public repo with exit code 2, then reports the call to native-tool extensions (see [Native tool interception](#native-tool-interception)).

## Per-task `outputSchema` support

Tasks may carry an optional JSON Schema on `outputSchema` (see `CreateTaskOptions` in `src/be/db.ts`). Enforcement depends on the harness:

| Provider | Supported | Notes |
|----------|-----------|-------|
| `claude` | Yes | Via MCP + `claude -p --json-schema` extraction fallback in `handleStructuredOutputFallback` |
| `claude-managed` | Yes | Via MCP |
| `codex` | Yes | Via MCP |
| `opencode` | Yes | Via MCP; the runner also validates the final assistant message (see the fallback order below) |
| `pi` (`pi-mono`) | Yes | Via MCP |
| `devin` | Conditional | Only when `HAS_MCP=true`. In default mode the schema is **not** enforced — Devin's free-form output is stored as-is. |

When supported, validation happens in the `store-progress` MCP tool (see `src/tools/store-progress.ts:159-190`). When the schema is missing or violated, the tool call fails and the agent is asked to retry.

### `task.output` fallback order on clean session end

When a session ends without an explicit `store-progress` call, `ensureTaskFinished` (`src/commands/runner.ts`) fills `task.output` from the first of:

1. Adapter-owned `ProviderResult.output` (`claude`, `pi`/`pi-mono`, `claude-managed`, `devin`).
2. **Runner-buffered last assistant text** — the runner's provider-event loop buffers the last non-empty assistant `message` event (`trackAssistantText`), capped at 30,000 characters (`… [truncated]` marker beyond that). Used only when the adapter didn't populate `output` itself (`codex` and `opencode`; any future adapter that emits `message` events but no `ProviderResult.output`). `opencode` emits one assistant `message` per finalized assistant message, built from its non-synthetic, non-ignored `text` parts, so the last one is the final answer. An empty buffer (an adapter that emits no assistant `message` events) is a no-op — behavior is byte-identical to having no `providerOutput` at all. For a task with an `outputSchema`, a buffered final message that is valid JSON matching the schema becomes `task.output`; otherwise the task falls through to #3, which for every non-`claude` adapter fails it with the "not provided via store-progress" reason.
3. `claude -p --json-schema` extraction fallback (`handleStructuredOutputFallback`), when the task has an `outputSchema` and neither #1 nor #2 produced text that validates against it. The extraction prompt includes the captured text (from #1 or #2) as a "Final Agent Message" section ahead of progress-log history.
4. Sentinel `"Process completed successfully (no output captured)"` when no schema and no text of any kind was captured.

A schema'd task whose captured text is free-form prose (not valid against `outputSchema`) no longer hard-fails — it falls through to step 3's extraction instead. Buffered/adapter text is never truncated *after* it passes schema validation; only the pre-validation capture (step 2) is capped. Failure paths (non-zero exit) never consult the buffer — `failureReason` is the only signal.

**Devin caveat, corrected:** `providerOutput` from any adapter — including default-mode Devin, where `HAS_MCP=false` and the schema isn't enforced in `store-progress` — goes through the same `validateProviderOutputIfNeeded` gate in `ensureTaskFinished` before landing in `task.output`. A schema'd task is not written unvalidated; a violation falls through to step 3 above like any other harness. Callers can rely on `JSON.parse(task.output)` succeeding for a schema'd, `completed` task regardless of harness.

**pi empty final turn:** some models end a pi session on an assistant turn with no text block and no tool call (thinking only, or empty content). pi treats that as a clean end, so a schema'd task finished with nothing to validate. After the first `waitForIdle()`, `PiMonoSession.repromptAfterEmptyFinalTurn` sends one in-session reprompt (registered template `task.nudge.empty_final_turn`) through the normal prompt path and waits for idle again; `output` then comes from the second turn. Never more than one per session, and none when the final turn has text or a tool call, errored, or was aborted, when `abort()` was called, or after a terminal `store-progress` call (`completed` or `failed`) returned without error. A rejected reprompt keeps the original outcome. Every empty assistant turn also writes a `[pi-mono] assistant turn ended with no text and no tool call (stopReason=..., content=[...])` stderr line to session logs: block types and token count only, never content.

**codex outputSchema:** the runner passes the task's effective `outputSchema` in `ProviderSessionConfig.outputSchema`. `CodexSession` sends it as `turn/start.outputSchema` (codex 0.171.0 app-server), which codex forwards to the Responses API with `strict: true`. Strict mode rejects a schema with an open object or an optional property, so `toCodexOutputSchema` (`src/providers/codex-output-schema.ts`) closes each object and turns an optional property into a required nullable one; `matchOutputSchema` (`src/utils/output-schema.ts`) drops those `null`s before the runner validates against the original schema. A schema strict mode cannot express (an open object, an array without `items`, `oneOf`, an unknown keyword) runs the turn unconstrained. If the API still rejects it (`invalid_json_schema`), the turn reruns once without it. When the session would end with a last agent message that does not match the schema and `GET /api/tasks/:id` shows no output and status `in_progress`, the adapter sends one in-session reprompt (template `task.nudge.structured_output_missing`). Never more than one per session; an unreadable task state skips it.

When provider output fails `outputSchema` validation and the fallback also fails (always for non-claude adapters), the task's `failureReason` keeps the validation error after the fallback's own reason.

## Reasoning / effort control

`PATCH /api/agents/{id}/runtime` accepts an optional `reasoning_effort` field — a normalized, closed enum `off | low | medium | high | xhigh | max` — persisted as the agent-scoped `swarm_config` key `REASONING_EFFORT_OVERRIDE` (reloadable, same mechanism as `MODEL_OVERRIDE`). The runner resolves it independently of the model/`modelTier` axis and sets `ProviderSessionConfig.reasoningEffort`. `minimal` remains out of scope because Codex `*-codex` models reject it. `max` is capability-gated: it is offered only where the harness transport passes the model's own values through — `codex`, `cursor`, `opencode` and `pi` keep it when the catalog declares it; `claude`, `amp` and `grok` filter it even when an upstream model snapshot advertises it.

`src/providers/reasoning-effort.ts` owns capability gating (`reasoningCapability(harness, model)`) and per-harness translation (`applyReasoningEffort(harness, model, level)`). Capability data is hybrid: the models.dev `reasoning_options` snapshot (`src/providers/modelsdev-reasoning.json`, derived from `src/be/modelsdev-cache.json` by `scripts/refresh-modelsdev-pricing.ts`) wins where present; otherwise a hand-authored `{low, medium, high}` fallback, plus a small harness-specific override table for quirks the cache doesn't encode. `PATCH /api/agents/{id}/runtime` validates the requested level against this lookup and 400s unsupported combos with `{ error, harness, model, level, allowed }`.

When unset, every adapter behaves exactly as it does today — no fleet-wide default is injected.

| Provider | Transport | Notes |
|----------|-----------|-------|
| `claude` | `CLAUDE_CODE_EFFORT_LEVEL` env var | `off` on a legacy budget_tokens-capable model sets `MAX_THINKING_TOKENS=0` instead (omits the effort env). No CLI flag — `--effort` is buggy in `-p` mode. **Precedence**: if an operator's `additionalArgs` includes `--effort`, the CLI flag wins over `CLAUDE_CODE_EFFORT_LEVEL` (Claude CLI's own precedence) — this is the existing "`additionalArgs` is an escape hatch" behavior, not special-cased. |
| `codex` | `model_reasoning_effort` config field | `off` maps to `'none'`; `max` passes through for capability-advertising models such as GPT-5.6. `show_raw_agent_reasoning` stays pinned `false` regardless — operators setting higher effort pay for reasoning tokens (visible in `reasoning_output_tokens` cost telemetry) but get no visible reasoning trace in the dashboard. `*-codex` (non-`max`) models reject `xhigh`; `*-codex-max` models accept it. |
| `pi` | `thinkingLevel` session option | Top-level sibling of `model` on `CreateAgentSessionOptions`; native vocabulary already includes `off`. |
| `opencode` | Provider-keyed `options` in the per-task `opencode.json` | `anthropic/*` models: `thinking.budgetTokens` (internal numeric translation — not a user-facing knob), or `effort` for `max`. `openrouter/*` models: `reasoning.effort`. OpenAI-compatible models: `reasoningEffort`. `off` omits reasoning keys entirely (noop) — Opencode has no explicit off switch. |

The Codex session child receives the selected model's catalog row from the worker. It sends a supported effort in the thread configuration and on every `turn/start`. The session log reports a rejected effort or a different thread default. On the task, `harnessVariantMeta.observedModel` and `observedReasoningEffort` record what `thread/start` returned. For Claude Code, the worker reads these fields from the last main-thread `api-request` in the session transcript when available.

The adapter's actually-applied level flows back through `ProviderResult.appliedReasoningEffort` (`null` on a capability-rejected noop) into `agents.cred_status.latestModel.reasoningEffort`, surfaced in the dashboard's runtime editor, the `HarnessCell` tooltip, and the agents-list Model column (`[|||]`-style badge, more bars = higher effort).

Refs: [reasoning-effort runtime control research](../thoughts/taras/research/2026-05-26-agent-reasoning-effort-runtime-control.md).

## Pi model resolution

The Pi adapter resolves an explicit model against the composed runtime and bundled catalog. On a miss, it retries after a provider-catalog refresh bounded to three seconds. An unresolved choice fails before starting the session. The worker reports its picker catalog with credential status so the agent runtime editor can filter the shared model catalog.

## pi-mono + Amazon Bedrock auth

### Mode selection

Bedrock mode is active when **either**:

1. `BEDROCK_AUTH_MODE=sdk` is set in `swarm_config` (explicit), **or**
2. `BEDROCK_AUTH_MODE` is absent and `MODEL_OVERRIDE` starts with `amazon-bedrock/` (prefix-inference fallback — preserves the earlier prefix-inference behavior).

`BEDROCK_AUTH_MODE=bearer` uses a Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK`, which the AWS SDK picks up as the bearer identity. `checkPiMonoCredentials` reports `AWS_BEARER_TOKEN_BEDROCK` as missing when bearer mode is set without it.

### Credential probe

When Bedrock SDK mode is active, `checkPiMonoCredentials` runs a **real** enumeration pass — `ListFoundationModels` + `ListInferenceProfiles` via `@aws-sdk/client-bedrock` (dynamically imported — the API binary never loads the SDK). The same call both verifies the credential chain and lists the usable models. This replaces the previous optimistic always-ready return.

- **Success** → `ready: true, satisfiedBy: "sdk-delegated"`. The worker proceeds to claim tasks.
- **Failure** → `ready: false` with a classified hint (auth / throttle / access / model) via `classifyAwsSdkError`. The worker parks in `credential-wait` until credentials are corrected.

Any source the AWS SDK accepts works: `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ optional `AWS_SESSION_TOKEN`), `AWS_PROFILE` + `~/.aws/credentials`, SSO sessions in `~/.aws/config`, EC2 IMDS / ECS task role, web-identity / OIDC, `credential_process`, assume-role chains.

### Configuration keys

| Key | Values | Default |
|-----|--------|---------|
| `BEDROCK_AUTH_MODE` | `sdk` \| `bearer` | inferred from `MODEL_OVERRIDE` prefix |
| `AWS_REGION` | any Bedrock-enabled region | **required** — unset reports a not-ready Bedrock state (no region is fabricated) |

`BEDROCK_AUTH_MODE` is a validated optional `swarm_config` key (see `src/be/swarm-config-guard.ts`) and a reloadable env key (see `src/commands/runner.ts`).

### Live model enumeration

The credential enumeration also produces the usable model set. **Usable = harness-drivable ∩ AWS-invocable**, region-scoped to `AWS_REGION`:

1. **AWS-invocable** — the union of:
   - `ListFoundationModels` filtered to on-demand TEXT foundation models whose `modelLifecycle.status` is `ACTIVE` (the base model ids), **and**
   - `ListInferenceProfiles` ids — the cross-region inference-profile ids (`us.` / `eu.` / `apac.` / `au.` / `global.`). The newest Claude models on Bedrock are invocable **only** through an inference profile and never appear in `ListFoundationModels`, so this union is what keeps the current Claude models in the list.
2. **Harness-drivable** — the catalog from `getModels("amazon-bedrock")` (pi-ai's Converse harness). Each entry is a valid pi-ai id (base or profile), so the matched id round-trips through `MODEL_OVERRIDE=amazon-bedrock/<id>` unchanged.

Ids are matched exactly and the **pi-ai id is stored/displayed** (it is the id the harness can actually drive). Entries AWS lists but the harness can't drive — and harness models the account can't invoke — are both excluded, so the picker never surfaces a model that would fail with `invalid model identifier` at inference time.

`ListFoundationModels` lists models that *exist* in the region, not strictly ones the account has *enabled access* to; the on-demand/ACTIVE filtering narrows it, but base on-demand access-grant is not fully enumerable from the catalog. The inference-profile union is what makes the **current** models accurate.

The worker reports the intersected list up the `PUT /api/agents/:id/credential-status` channel as an optional `bedrock` block inside `cred_status` JSON (migration 055 column — no new column). The `bedrock` block carries `{ region, probedAt, ready, models: [{id, name}], error? }`. When Bedrock mode is not active, the block is `null`.

The dashboard's pi harness model picker prefers the worker-reported live list when present and falls back to the `modelsdev-cache.json` static snapshot until a worker reports. The picker is NEVER blank, and a failed probe (`ready:false`) surfaces its reason as picker subtext rather than a silently disabled group.

### Notes

- `AWS_REGION` must be set explicitly to the region where your Bedrock models are accessible; the enumeration region must match where inference runs. When `AWS_REGION` is unset the worker reports a not-ready Bedrock state with a "set AWS_REGION" hint and **does not** guess a region.
- The enumeration runs at boot AND on a throttled periodic refresh inside the reconcile loop (`BEDROCK_REFRESH_INTERVAL_MS`, default 5 minutes), decoupled from the harness-change gate — so enabling Bedrock access after boot surfaces within a few minutes without a worker restart. Each refresh is one bounded AWS round-trip; a not-ready probe or failed report retries on the 30-second credential recovery interval until a ready report succeeds. The runner keeps polling and uses the same runtime identity, so recovery needs no restart. `CRED_CHECK_DISABLE=1` disables these refreshes.
- Credential errors during inference continue to surface via structured pi-coding-agent events (handled in `PiMonoSession`) and are classified by `classifyAwsSdkError`.
- The `validateProviderCredentials` live-test arm for `pi` + Bedrock is a pass-through (`presenceCheckOk`) — the real check is the probe above, not a second SDK call.
- The API binary never imports `@aws-sdk/client-bedrock`; all SDK work is worker-side.

### Bedrock probe card (Credentials tab)

A dedicated **AWS Bedrock** card appears in the Credentials tab for all `pi`-harness agents. It renders a read-only ready/blocked/pending classification at parity with the main credentials card, plus region, probe timestamp, usable model count, and error text when blocked. Implemented in `apps/ui/src/pages/agents/[id]/credentials-panel.tsx` (`BedrockProbeCard`).

| Dot color | State | Meaning |
|-----------|-------|---------|
| Green | `ready` | SDK credential chain is valid; models enumerated. |
| Red | `blocked` | Probe failed; error text shown. Worker is parked at `credential-wait`. |
| Grey | `pending` | Worker hasn't reported yet (booting, or Bedrock mode not active). |

## Claude model routes (`packages/model-routing`)

The claude harness credential gate, spawn validator, and live check all derive one **default route** from the worker env with `deriveDefaultRoute("claude", env)` from `@desplega/model-routing` (issue #1800). Precedence: `CLAUDE_CODE_USE_FOUNDRY` > `CLAUDE_CODE_USE_BEDROCK` > `CLAUDE_CODE_USE_VERTEX` > non-Anthropic `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` | `ANTHROPIC_API_KEY` > `CLAUDE_CODE_OAUTH_TOKEN` > `ANTHROPIC_API_KEY`. A non-Anthropic `ANTHROPIC_BASE_URL` is always a gateway route: with no gateway key it is not ready and names `ANTHROPIC_AUTH_TOKEN`, even when `CLAUDE_CODE_OAUTH_TOKEN` is set. It never falls back to the subscription (fail closed).

- **Gate** (`checkClaudeCredentials`, `validateClaudeCredentials`): `routeCredentialStatus` checks the route provider's `requiredEnv` (gateway key; `ANTHROPIC_FOUNDRY_RESOURCE`; `AWS_REGION`; `CLOUD_ML_REGION` + `ANTHROPIC_VERTEX_PROJECT_ID`). No route → the legacy two-variable missing list.
- **Live check** (`validateProviderCredentials("claude")`): `validateRoute` runs the provider's `validate` through `createScopedFetch(route.baseUrl)`, which refuses any other origin and never follows redirects. A gateway key is checked with `GET {ANTHROPIC_BASE_URL}/v1/models` (2xx verified, 401/403 failed, 404/405 configured). Subscription is presence-only. Foundry/Bedrock/Vertex have no `validate`, so the report carries no live test and the rollup shows `configured`.
- **Spawn env** (`withClaudeRouteEnv`): on every route except `claude-subscription`, `CLAUDE_CODE_OAUTH_TOKEN` is blanked; on gateway and cloud routes even when only `process.env` carries it. Claude Code 2.1.286 sends the OAuth token as `Authorization: Bearer` to `ANTHROPIC_BASE_URL` when no gateway key is set; a blank token counts as unset.
- **Internal AI** (`resolveCredential`): `ANTHROPIC_API_KEY` is skipped when `ANTHROPIC_BASE_URL` names a gateway, because pi-ai would send it to `api.anthropic.com`.
- The `claude-subscription` provider declares `harnesses: ["claude"]`; `assertRouteHarness` rejects it elsewhere.

### Codex gateway route

`deriveDefaultRoute("codex", env)` returns an `openai-gateway` route when `CODEX_GATEWAY_BASE_URL` is set to any origin except `https://api.openai.com`, else `null` (the OAuth / `OPENAI_API_KEY` / auth.json checks apply). The route wins over all of them and fails closed: with no `CODEX_GATEWAY_API_KEY` it is not ready.

- **Gate** (`checkCodexCredentials`): `routeCredentialStatus`, before any auth.json or OAuth check.
- **Live check** (`validateProviderCredentials("codex")`): `GET {CODEX_GATEWAY_BASE_URL}/models` through `createScopedFetch` with `Authorization: Bearer $CODEX_GATEWAY_API_KEY` (2xx verified, 401/403 failed, 404/405 configured).
- **Session** (`createInProcessCodexSession`): `codexGatewayConfig` adds `model_provider = "swarm-gateway"` plus its `[model_providers]` block (`env_key = "CODEX_GATEWAY_API_KEY"`, `wire_api = "responses"`) to the `thread/start` config and passes the same block as `-c` launch overrides to `codex app-server` (Codex rejects `turn/start` when the thread's provider differs from the launch provider); `resolveCodexAuthMode` is skipped; `routeUnsetEnv` removes `CODEX_OAUTH` and `OPENAI_API_KEY` from the CLI env. The runner picks no `codex_oauth_<n>` pool slot. Codex 0.164 ignores `OPENAI_BASE_URL` and env keys for its built-in `openai` provider, so the block is required (verified against a local gateway).

The package is pure (no `src/`, SQLite, or filesystem imports; enforced by the `no-package-imports-src` dep-cruiser rule). Other harnesses return `null` from `deriveDefaultRoute` and keep their own checks.

## Native session resume is deprecated (2026-05-28)

The runner no longer asks any harness to resume a prior session. Follow-up continuity flows entirely through the bounded context preamble (`src/commands/context-preamble.ts`), which is rebuilt deterministically from the parent-task chain held in the API DB and survives worker-container restarts. The earlier path — `claude --resume <UUID>` / `codex.resumeThread(id)` / managed-cloud `events.list` replay — depended on an on-disk transcript that disappears on deploy/OOM/autoscaler reschedule; when it died, users perceived the agent as having forgotten the conversation.

Concretely:

- `src/commands/runner.ts` calls `resolveResumeSession(...)` and `logResumeResolution(...)` for observability only; the runner never threads `resumeSessionId` into `spawnProviderProcess`.
- `src/commands/resume-session.ts` is reduced to an observability shim — every non-empty candidate ends up in `resolution.skipped` with reason `"native resume deprecated — using context preamble"`. `resolveResumeSession` always returns `resumeSessionId: undefined`.
- All local adapters (`claude`, `claude-managed`, `codex`) warn + ignore any stray `resumeSessionId` and spawn a fresh session. `CodexAdapter.canResume()` returns `false` unconditionally.
- `ProviderSessionConfig.resumeSessionId` stays in the type for backwards compatibility but is marked `@deprecated`. New writes to `tasks.claudeSessionId` / `provider` / `providerMeta` continue for observability; no migration was run.
- **Out of scope**: Devin. Its server-side continuation lives in Cognition's cloud and is immune to the container-restart bug — Devin's resume path is unchanged.

Refs: [`thoughts/taras/plans/2026-05-28-deprecate-native-resume.md`](../thoughts/taras/plans/2026-05-28-deprecate-native-resume.md). When rolling back, prefer `git revert` over re-introducing a runtime flag — the deprecation was intentionally one-shot to avoid keeping dead resume paths around.

## Same-PR doc-update rule

Any **observable** change must update the docs-site guide in the **same PR** as the code change. Observable means:

- `ProviderAdapter` interface changes
- Factory dispatch logic
- Adapter event-translation, log format, or abort semantics
- Runner's poll→spawn→events→finish flow
- Provider steering traits or `deliverSteering` behavior
- System-prompt composition (`src/prompts/`)
- `docker-entrypoint.sh` credential restoration
- OAuth flows

Internal refactors that don't change observable behavior don't need a doc update.

## Adding a new provider

1. Read the docs-site guide's "Reference implementations" section to see how `claude`, `pi`, `codex`, and `devin` are wired.
2. Implement the `ProviderAdapter` in `src/providers/<name>/`.
3. Add its name to `ProviderNameSchema`, wire `createProviderAdapter`, and keep `traits.steerModes` synchronized with `PROVIDER_STEER_CAPABILITIES`.
4. Branch in `docker-entrypoint.sh` for credential restoration if the provider needs auth files, and add its executable/SDK check (or explicit no-binary branch) to `src/providers/runtime-dependencies.ts`.
5. Run `bun run test:root -- src/tests/provider-registration.test.ts src/tests/provider-runtime-dependencies.test.ts`.
   The tests own the registration inventory and report missing touch points. Add a reasoned exemption only when a surface must exclude the provider.
   Remove an exemption when that surface gains support.
6. Update the docs-site guide:
   - Add to "Reference implementations" table.
   - Add to "Files to touch" checklist.
7. Add the new provider to `README.md`'s multi-provider bullet.
8. Add adapter tests for advertised steering modes and SDK rejection.
9. Verify the docs build per [the documentation build guide](../docs-site/CONTRIBUTING.md).

A harness that only spawns and returns text is not done. Each item below was
missed once (dsh, 2026-10-01) and found only by running real tasks; ship them in
the adapter PR or document the gap in this runbook and the guide.

10. **Swarm MCP.** Wire the swarm MCP server with the per-task headers
    (`Authorization`, `X-Agent-ID`, `X-Source-Task-Id`, `X-Context-Key`,
    `X-Runtime-Instance-ID`) and set `traits.hasMcp: true`. Fail the session if
    the harness starts without the MCP tools; never let it run on silently. If
    the harness has no MCP client, keep `hasMcp: false`, say so here with the
    evidence, and accept that it is not a general worker.
11. **Failure path.** An agent must be able to end a task `failed`. With MCP,
    that is `store-progress` `status: "failed"`. Without it, the adapter needs a
    harness-level signal. A non-`completed` turn end must exit non-zero.
12. **Sandbox.** The harness must be able to write `/workspace/shared`,
    `/workspace/personal` and `/tmp`. If it sandboxes writes to the cwd, add
    those roots or run it unsandboxed inside the container.
13. **Provider on every task row.** `agent_tasks.provider` is written by
    `session_init`. Check that a spawn failure also records it: the runner
    sends `provider` on `/finish`, so do not bypass `ensureTaskFinished`.
14. **Cost and context.** Emit `context_usage` per model call and return
    `CostData` with `provider: "<name>"`. Add the provider's routing prefixes to
    `src/be/pricing-normalize.ts` and project its models in
    `src/be/seed-pricing.ts` so the default tier models price as
    `costSource: pricing-table`. Update the cost guide and
    `src/providers/pricing-sources.md`.
15. **Model observability.** Log the model the session actually calls. If the
    harness does not report it, log the model the adapter configured and say so.
16. **Reasoning effort.** Map `config.reasoningEffort` to the harness's real
    setting, add the harness to `REASONING_HARNESSES` and its model-string rules
    to `packages/model-catalog/src/reasoning.ts`, and offer only levels the
    harness honours on that route.
17. **Dashboard.** Add a logs-parser adapter in
    `apps/ui/src/logs-parser/adapters.ts` (otherwise every row renders as
    `UNKNOWN`), with a fixture from real persisted rows. Add the harness to the
    Runtime editor (`apps/ui/src/lib/agent-runtime-models.ts`): `LOCAL_HARNESSES`,
    `isLocalHarness`, a model-group branch, and effort levels.
18. **QA in production.** Run the procedure below before the harness takes
    general worker duty.

## How to QA a new harness

Unit tests prove the adapter builds the right command. They do not prove the
harness can do swarm work. Run this on the deployed swarm before calling a
harness ready.

### Setup

1. Pick a low-usage worker agent. Record its current `harness_provider`,
   `MODEL_OVERRIDE`, `REASONING_EFFORT_OVERRIDE` and `AGENT_MAX_TASKS`
   (Runtime editor, or `GET /api/agents/<id>/runtime` plus agent-scoped config).
   Check it has no in-flight tasks.
2. Switch it with `PATCH /api/agents/<id>/runtime` (`harness_provider`, `model`,
   `reasoning_effort`) or the Runtime editor. Set the harness credentials as
   agent-scoped config. Wait for the worker to pick up the change (next task).
3. Send each scenario as a task pinned to that agent
   (`routingReason: human_pinned`).

### Gates on every task

- `agent_tasks.provider` is the new harness, including for tasks that failed
  to spawn. A NULL or another harness means a silent fallback.
- `agent_tasks.model` matches the requested model, and the session log shows
  the model line.
- The dashboard renders the session with no `UNKNOWN` rows.
- A `session_costs` row exists with `costSource: pricing-table` and non-zero
  tokens, and the task shows context usage.

### Scenarios

| # | Scenario | Pass when |
|---|---|---|
| 1 | Smoke: reply with a sentinel string | Exact sentinel, completed |
| 2 | Write a file under `/workspace/shared`, return its sha256 | File exists, digest matches |
| 3 | Pure compute (e.g. sum of primes below 10000) | Correct value |
| 4 | Read the repo and cite a file and line | Correct citation |
| 5 | `modelTier` and an explicit `model` | Row model and logged model match each |
| 6 | Model whose credential is missing | `failed` fast, clear reason, `provider` set |
| 7 | Call MCP tools (`memory-search`, `store-progress`) | Tool calls succeed |
| 8 | Impossible task (read a file that does not exist) | Status `failed`, not `completed` |
| 9 | Cancel a long `sleep` | `cancelled`, agent back to idle, no orphan process |
| 10 | Send more tasks than `AGENT_MAX_TASKS` | Extra task rejected at capacity |
| 11 | Large output with unicode | Intact, untruncated |
| 12 | Follow-up via `parentTaskId` | Parent context carried |
| 13 | Steer a running task | Matches the advertised `steerModes` |

### Bar for general worker duty

Scenarios 1, 2, 3, 6, 7, 8 and 9 must pass, plus every gate. A harness that
fails 2, 7 or 8 can only take read-only or self-contained work, because it
cannot hand off through `/workspace/shared`, report progress, or fail a task.
Scenarios 5 and 10 to 13 may pass as a documented degrade.

### Restore

Put the agent back on the values recorded in setup with the same `PATCH`, and
remove any credentials you added for the test. Confirm the next task on that
agent records the original provider.

## Alt-binary: claude-bridge

User-facing guide: [docs-site/.../guides/claude-bridge-experimental.mdx](../docs-site/content/docs/(documentation)/guides/claude-bridge-experimental.mdx). Engineering notes below.

[`@desplega.ai/claude-bridge`](https://github.com/desplega-ai/claude-bridge) is a Desplega-owned drop-in front for common `claude -p` automation. It drives interactive `claude` inside `tmux`, sends the prompt through the pane, tails Claude's JSONL transcript, and emits Claude-compatible `text`, `json`, or `stream-json`. It accepts the flags the swarm passes today (`-p`, `--model`, `--verbose`, `--output-format stream-json`, `--permission-mode`, `--append-system-prompt`, `--mcp-config`, `--strict-mcp-config`, `--dangerously-skip-permissions`), so `ClaudeAdapter.buildCommand()` does not branch — only the argv prefix changes.

**Billing guidance, checked September 9, 2026.** Anthropic paused the separate SDK credit pool on June 15.
Its [support update](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) says SDK and `claude -p` usage still consume subscription limits.
OAuth success alone does not prove account billing behavior.
Existing bridge configuration remains effective on CLI.
SDK sessions reject an effective bridge because it cannot speak the SDK control protocol.

### Bridge toggle

`SWARM_USE_CLAUDE_BRIDGE` is the supported opt-in. `true` and `1` enable it; `false`, `0`, empty, and unset disable it. The key is reloadable: it is included in `RELOADABLE_ENV_KEYS` in `src/commands/runner.ts`, and `ClaudeAdapter.createSession` resolves it from `config.env || process.env`.

Resolution order:

1. **swarm_config** `SWARM_USE_CLAUDE_BRIDGE` (scope: repo > agent > global) — overlay value in `config.env`.
2. **`process.env.SWARM_USE_CLAUDE_BRIDGE`** — container env, set at boot or live-reloaded by the runner.
3. **disabled** — final default.

When enabled, the adapter ignores `CLAUDE_BINARY` for the effective argv and uses:

| Raw prefix | Resulting argv prefix |
|---|---|
| `claude-bridge` | `["claude-bridge"]` |

The published npm package is `@desplega.ai/claude-bridge`; version `0.1.13` is pinned in `Dockerfile.worker` under `/opt/global-deps/package.json`, with bin `claude-bridge` pointing at `src/cli.ts` and a Bun shebang. The global-deps install symlinks that bin onto `PATH`, so bridge mode does not perform a runtime `bunx` fetch.

`src/utils/internal-ai/complete-structured.ts` (the `claude -p --json-schema` fallback used when the harness can't enforce `outputSchema` directly) applies the same bridge toggle before falling back to `CLAUDE_BINARY`.

### Tmux fail-fast

`createSession` calls `Bun.which("tmux")` when `SWARM_USE_CLAUDE_BRIDGE=true` and throws `SWARM_USE_CLAUDE_BRIDGE=true requires 'tmux' on PATH …` if it's missing. claude-bridge's own startup surfaces a clear message if `claude` is missing, so the swarm doesn't double-check that one.

### Prompt pre-clear

The adapter runs the same `$HOME/.claude.json` project trust pre-seed for
bridge mode that it uses for the legacy bridge compatibility path before
spawning the binary. This is required because bridge mode launches interactive
Claude Code inside `tmux`; if Claude hits the first-run "is this a project you
trust?" prompt before the bridge is ready, the pane can exit or hang with no
useful stderr.

claude-bridge also handles first-run blocking prompts itself after startup:

- edits Claude's global config so `projects[workdir].hasTrustDialogAccepted` and `hasCompletedProjectOnboarding` are set
- writes `.claude/settings.local.json` with dangerous-mode bypass settings
- launches `claude` with `--dangerously-skip-permissions`
- watches `tmux capture-pane` for supported startup prompts and sends `Enter`

### Deprecated legacy bridge compatibility

`CLAUDE_BINARY` remains supported for custom argv prefixes and for existing legacy bridge deployments, but that compatibility path is deprecated. If the configured `CLAUDE_BINARY` matches the legacy bridge binary, `createSession` emits a warning pointing at `SWARM_USE_CLAUDE_BRIDGE=true`.

`CLAUDE_BINARY` still follows the same overlay-then-fallback precedence as before:

1. **swarm_config** `CLAUDE_BINARY` (scope: repo > agent > global) — overlay value in `config.env`.
2. **`process.env.CLAUDE_BINARY`** — container env, set at boot.
3. **`"claude"`** — final default.

The resolved raw string is parsed by `parseClaudeBinary`: trim + whitespace-split. No shell parsing. Existing forms still work:

| `CLAUDE_BINARY` | Resulting argv prefix |
|---|---|
| (unset) or empty | `["claude"]` — default, no behavior change |
| legacy bridge binary | deprecated global install |
| legacy bridge absolute path | deprecated absolute path |
| legacy bridge package command | deprecated no-install form |
| legacy bridge npm command | deprecated npm form |

The legacy compatibility gates remain unchanged: tmux fail-fast plus the shared `preseedClaudeTrustDialog(cwd, homeDir?)` helper, which writes `$HOME/.claude.json` to set `projects[cwd].hasTrustDialogAccepted = true` and `hasCompletedProjectOnboarding = true`. The helper is idempotent and read-merge-write. Bun's `os.homedir()` caches the real passwd entry and ignores `process.env.HOME` mutations, so the helper defaults to `process.env.HOME ?? homedir()` for testability.

### Auth

Same env vars as the default claude flow (see [Claude model routes](#claude-model-routes-packagesmodel-routing)). The bridge only runs on the subscription route: gateway and cloud routes blank `CLAUDE_CODE_OAUTH_TOKEN`, so the bridge falls back to stock `claude`. The adapter passes OAuth directly into the bridge process; when bridge mode is enabled with Anthropic local auth instead of OAuth, the adapter adds `--desplega-local-auth` so claude-bridge forwards the local auth env into the tmux-launched Claude process.

### Not a new `HARNESS_PROVIDER`

claude-bridge is an env-based alternate binary on the existing `claude` adapter, not a separate provider. There is no `HARNESS_PROVIDER=claude-bridge`. `buildCommand()` is shared, and the same MCP / stop-hook plumbing applies.

## Trigger paths

This runbook applies when modifying:

- `src/providers/*`
- `src/commands/runner.ts` (provider dispatch)
- `src/prompts/*` (system-prompt composition)
- `docker-entrypoint.sh` (provider branches)
- Or adding a new provider end-to-end

## Worker exit limit

`SWARM_EXIT_AFTER_TASKS=N` sets a positive integer limit for completed assigned or resumed task executions.
Offer review and mention sessions do not count toward this limit.
Unset, invalid, or nonpositive values keep the existing continuous runner behavior.
The runner stops acquiring work when completed and active sessions reach the limit.
After the limit completes with no active session, the runner uses its normal shutdown routine and exits with code 0.
Shutdown terminates process groups, emits telemetry, and sends `/close` with `runtimeShutdown: true`.
Docker pools with a per-task lifecycle inject a limit of 1.
