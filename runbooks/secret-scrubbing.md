# Secret scrubbing runbook

Centralized scrubber for any path that emits to logs, stdout/stderr, the `session_logs` table, or `/workspace/logs/*.jsonl`.

## Rule

Never print raw env values, credential-pool entries, OAuth payloads, webhook bodies, or tool output that may embed tokens. Wrap output through `scrubSecrets` at the **egress** point, not the source.

```ts
import { scrubSecrets } from "./utils/secret-scrubber";
console.log(scrubSecrets(maybeContainsToken));
```

Module: `src/utils/secret-scrubber.ts`.

## Cache refresh

After reloading `swarm_config` or rotating credential pools, call `refreshSecretScrubberCache()` so newly-added secrets get covered. `/internal/reload-config` and worker credential-selection already do this.

Secret `swarm_config` writes also register the new plaintext with the scrubber synchronously before the write call returns. This closes the in-process window between rotating a secret and persisting task output or rendering an automatic Slack completion that contains it. Callers adding another runtime secret source must likewise call `registerVolatileSecret(value, name)` at the successful write/rotation boundary. On the API, a new *stored* (encrypted) secret source calls `registerStoredSecret(value, name)` from `src/be/secret-registry.ts` at its encrypt site instead, and adds a loader to `loadSecretRegistry()`.

## Secret registry (API)

`src/be/secret-registry.ts` loads every stored secret at API boot, before listen and before the retro-sweep: secret `swarm_config` rows of all scopes (incl. `connection.<slug>.secret`), OAuth app client secrets and authorization tokens (provider and MCP apps share these tables), script API bearer tokens, and runtime controller credentials. Each value is registered with its base64, base64url (incl. offset-shifted windows, e.g. inside `Basic` auth) and URL-encoded forms through `registerVolatileSecret`. Markers are `config:<KEY>`, `oauth:<provider>:<client_secret|access_token|refresh_token>`, `script-api:<id>` and `runtime-controller:<id>:<key>`. The registry is append-only: deleted or rotated values stay registered. A row that cannot be decrypted is counted and skipped; the boot log line `[secret-registry] registered config=… oauth=… scriptApi=… runtimeController=… failed=…` carries counts only.

Volatile registration is process-local. It does not update another already-running API or worker process. Cross-process coverage begins only after that process reloads the config or otherwise learns and registers the new value; deployments with multiple API replicas must coordinate reloads when rotating shared secrets.

Runtime tokens use `runtime:<runtimeId>` registration names. Revocation removes their volatile registrations after commit with `unregisterVolatileSecret(name)`.
Stored secret registrations retain their existing append-only behavior. Structural patterns still scrub revoked `aseph_` tokens.

## Coverage

The scrubber is worker/API-neutral: it reads `process.env` and its process-local volatile registry, but never accesses the database. It is safe to import from either side without violating the DB boundary.

It covers:

- **Env-sourced values:** any env value ≥12 chars exact-match, plus comma-separated pool components.
- **Runtime config values:** successful secret `swarm_config` writes register values ≥12 chars for immediate, process-local exact-match scrubbing.
- **Stored secrets (API only):** every value the secret registry loads at boot or registers at a write, plus its encoded forms.

`scrubSecrets` first asks a gate, `mayRedactWith`: a one-pass literal search that clears a text no rule can touch. A cleared text is returned as is, and only the rest pays for the full scrub. **A false "clean" leaks a secret on every write path.** A new pass, trigger or rule shape in `scrubWithMatcher` needs a matching clause in `mayRedactWith`. `src/tests/secret-scrub-gate.test.ts` compares both with `scrubUngatedForTesting`, the full scrub without the gate; never use `scrubSecrets` as the reference there, because it asks the gate itself.

All known values (env and volatile) are matched by one combined, longest-first alternation regex, rebuilt lazily when either set changes, so the cost stays flat as the set grows.
- **Structural patterns:** GitHub PATs, ACP session tokens (`aseph_`), Anthropic/OpenAI/OpenRouter `sk-*`, Slack `xox*`, JWTs, AWS access keys, Google API keys, plus vendor shapes gitleaks lacks (Resend `re_`, Google `ya29.`, `1//0` and `AQ.`, Discord webhooks, xAI `xai-`, bare Telegram bot tokens, Stripe webhook `whsec_`, Groq `gsk_`, Tavily `tvly-`, LangSmith `lsv2_`, CircleCI `CCIPAT_`, HubSpot `pat-<region>-`, New Relic `NRAK-`, Sentry DSN keys).
- **PEM private keys:** a complete block keeps its armor; a block cut off before its END line (`head`, an output cap, an unterminated JSON `private_key`) loses everything after BEGIN that looks like base64.
- **Object keys:** `scrubObject` scrubs keys as well as leaves. Two keys that redact to the same marker keep both entries, the later one suffixed `#2`, `#3`, and so on.
- **Vendor shapes (pass 5):** the gitleaks default rule set, vendored at `scripts/vendor/gitleaks/gitleaks.toml` and generated into `src/utils/secret-rules.generated.ts`. A rule runs only when the text contains one of its keywords. A match counts only when its secret clears the rule's entropy floor and no allowlist claims it. Only the secret is replaced, with `[REDACTED:gitleaks:<rule id>]`, so the key name around it stays readable. The generator widens gitleaks' trailing boundary (a quote, whitespace or `;`) to also accept `.`, `,`, `:`, `)`, `]`, `}`, `>`, `|`, `/`, `&`, `?` and `#`, so a token at the end of a sentence, in a CSV field or in a URL path or query is caught too. `generic-api-key`, the curl rules, `private-key` and path-scoped rules are excluded; the generator records each reason in the generated file.

## TEXT columns

Every TEXT column in the schema is classified in `.text-columns.json`, and `scripts/check-text-columns.ts` (merge-gate, Lint and Type Check) fails on an unclassified or stale entry:

- `"scrubbed"`: every writer scrubs the value. A writer that takes free text should type its parameter as `ScrubbedText` (the brand `scrubSecrets` returns), so `tsc` rejects a raw string.
- `{"exempt": "<reason>"}`: ids, enums, timestamps, hashes, or values that must round-trip byte-exact (ciphertext, credential stores, `kv_entries.value`).
- `{"pending": "<note>"}`: free text whose writers are not scrubbed yet. The note names the batch that flips it.
- `{"sealed": "<reason>"}`: byte-exact replay state (durable script-run args, journal step results). Writers encrypt it with `sealJson` from `src/be/sealed-json.ts`. Replay readers call `openSealedJson`; everything a person sees goes through `sealedJsonForDisplay`, which redacts. Workflow runs split instead: `workflow_runs.context` and `workflow_run_steps.output` hold the scrubbed value for display and SQL filters, and the sealed `context_replay` / `output_replay` columns hold the exact value. Run and step reads default to the replay view (`src/be/workflow-replay.ts`); the runs API and `get-workflow-run` ask for `display`. A sealed copy that cannot be opened fails the run with `WorkflowReplayStateError`; it never falls back to the redacted copy. Rows written before the split have no replay copy and replay the plain column.

Executable source (`scripts.source`, `script_versions.source`, `script_run_sources.source`, and legacy `script_runs.source`) is neither redacted nor sealed: redaction changes what runs. `script-upsert`, inline `script-run` and durable launches refuse a source that embeds a registered secret value (any encoded form) or matches a gitleaks rule, before it runs or persists (`src/be/scripts/source-secrets.ts`). The error names the key or rule id and points to credential bindings or `ctx.swarm.config.get`.

Do not scrub inside `db-client.execute()`: a blanket scrub corrupts byte-exact values and runs regexes inside the write lock.

## Adding a new secret shape

1. Extend `SENSITIVE_KEY_EXACT` (env-key match) or `TOKEN_REGEXES` (structural pattern) in `src/utils/secret-scrubber.ts`. Check first whether a gitleaks rule already covers it.
2. Add a regression test in `src/tests/secret-scrubber.test.ts`, or a runtime-built positive in `src/tests/fixtures/secret-corpus.ts`.
3. Bump `SCRUBBER_RULES_VERSION` (see Retro-sweep).

## Refreshing the gitleaks rules

1. Replace everything below the marker line of `scripts/vendor/gitleaks/gitleaks.toml` with upstream `config/gitleaks.toml` at the new tag, and update `version`, `commit` and `sha256` in its header. Keep `version` in step with `GITLEAKS_VERSION` in `scripts/gitleaks.sh`.
2. Run `bun run build:secret-rules`. It fails on any RE2-only syntax it cannot convert, on an allowlist regex that mixes anchored and unanchored `|` branches (it rewrites `^a|b$` to `^(?:a|b)$` itself), on a body that does not match the header sha256, and on an `EXCLUDED` id upstream no longer has.
3. Run `bun run test:root -- src/tests/secret-rules.test.ts`. A new rule that trips the 50 ms ReDoS bound gets fixed in the generator or added to `EXCLUDED` with a reason.
4. Bump `SCRUBBER_RULES_VERSION`. CI's `check:secret-rules` fails if the generated file is stale.

## Retro-sweep

A new rule protects only rows written after it ships. `src/be/boot-scrub-sweep.ts` re-scrubs stored rows once per `SCRUBBER_RULES_VERSION`, so **bump the version on every rule change** (key, suffix, regex, pass, or threshold) and on every new sweep target: an install that finished the previous version never sweeps a target added after it.

- Runs after the API starts listening, fire-and-forget. Done marker: `seed_state(kind='maintenance', key='boot-scrub-v<N>')`. Per-table resume cursor: `boot-scrub-v<N>:<table>:cursor`.
- Swept columns, in order: `session_logs.content`; `agent_tasks.task`, `output`, `failureReason`, `progress`; `agent_memory.name`, `content`, `summary`; `agent_memory_version.content`; `events.data`; `workflow_run_steps.input`, `output`, `error`, `diagnostics`; `workflow_runs.triggerData`, `context`, `error`; `kv_entries.value` in the `dreaming-v2` namespace (every key: memory and profile pre-images, trim and heartbeat state, drafts, results copy swarm text, so they are redacted with their source). Before scrubbing a `dreaming-v2` value, the sweep folds each legacy `<field>Hex` copy back into `<field>`, since the scrubber cannot see a secret inside hex. Before redacting a step `output` or run `context` whose replay column is NULL, the sweep seals the original there.
- Selective: `createSweepScrubber` (`src/utils/secret-scrubber.ts`) uses the same gate as `scrubSecrets` (see Coverage) and resolves the known values once per slice. A cleared row is one the full scrub leaves unchanged, so a bump never needs a per-rule delta. Each `TOKEN_REGEXES` entry carries `lits`, literals every match of its regex contains.
- Paced: slices of 5 ms, then a rest that grows while the event loop lags and shrinks while it is idle. `bun scripts/bench-boot-scrub-sweep.ts gen|run <db>` measures rows/s and loop gaps on a large local DB.
- `BOOT_SCRUB_MODE=forward-only` (Settings → Configuration) skips the backfill: the new rules apply to new writes only, no stored row is read, and `seed_state` gets `boot-scrub-skipped-v<N>` (hash = fingerprint of the rule tables). Back on `backfill`, the next boot sweeps the current version, which covers every skipped one, and clears the skipped records. Switching to `forward-only` mid-sweep halts it at the next batch; the cursors stay.
- It **redacts matching rows in place**. That is irreversible (a redaction, not a deletion). Take a copy first if forensic evidence matters.
- Regexes run outside the write lock. Each write is compare-and-set on the value read, so a concurrently updated row is skipped, not clobbered.
- `agent_memory` rows go through the memory store: FTS is rewritten, `contentHash` recomputed, and the embedding and `memory_vec` row dropped. The sweep then runs the re-embed backfill.
- A row whose scrub would turn valid JSON into invalid JSON is skipped and counted as `skipped_invalid_json`.
- Log line per table (counts only): `boot-scrub-v<N>: <table> scanned=… changed=… skipped_invalid_json=…`.
- To re-run a version by hand, delete its done row from `seed_state` and restart the API.
