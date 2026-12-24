# Pricing sources

This page lists the sources that feed the `pricing` table. Operators bumping a
rate by hand should also update this file.

## Primary pricing freshness: runtime models.dev refresh

- **Runtime module**: `src/be/pricing-refresh.ts`
- **Upstream**: `https://models.dev/api.json`, fetched with `If-None-Match`.
- **Boot wiring**: after `seedPricingFromModelsDev()`, the API server starts one
  non-blocking refresh and then repeats every 12 hours with `setInterval`.
- **Update rule**: project upstream through `buildModelsDevSeedRows()` and insert
  a new `effective_from=Date.now()` row only when the model/token class is new
  or the active price changed. Identical prices are no-ops.
- **Growth bound**: after each refresh, keep only the latest two rows per
  `(provider, model, token_class)` triple.
- **Pinned local entries**: safe by construction. The runtime refresh only adds
  pricing rows; it does not rewrite or delete the committed snapshot.

## Live UI catalog: GET /api/models-catalog

Credential-scoped LiteLLM discovery (`PROVIDER_MODEL_DISCOVERY`) supplies session
limits only to embedded OpenCode. It does not discover prices or change this
catalog, overlays, billing or historical context snapshots. The effective
session window overrides the catalog for context telemetry; see the
[gateway guide](../../docs-site/content/docs/(documentation)/guides/provider-auth/model-gateways.mdx#model-limit-discovery).

- **Runtime module**: `src/be/models-catalog.ts`; route in
  `src/http/models-catalog.ts`.
- Every successful models.dev fetch in the runtime refresh above also updates
  an in-memory slim catalog (openrouter / anthropic / openai / amazon-bedrock /
  nan / helmcode only, picker-relevant fields only). The UI model picker
  (`apps/ui/src/lib/agent-runtime-models.ts` via `useModelsCatalog()`) prefers
  this over its build-time snapshot, so new models appear without a deploy.
- Pinned limited-availability entries (`PINNED_MODELSDEV_ENTRIES`) are
  re-merged from the vendored snapshot when models.dev doesn't list them yet.
- Until the first successful fetch (or when models.dev is unreachable) the
  endpoint serves the vendored snapshot with `source: "snapshot"`.

## Fallback/UI catalog: vendored models.dev snapshot

- **Fallback path**: `src/be/modelsdev-cache.json`
- **UI compatibility path**: `apps/ui/src/lib/modelsdev-cache.json` symlinks to the
  backend snapshot so existing UI imports keep working.
- **Loaded by**: `src/be/modelsdev-cache.ts` → `src/be/seed-pricing.ts` →
  `seedPricingFromModelsDev()`,
  called from `src/server.ts` after `initDb`.
- **Role**: cold-start fallback seed for pricing when models.dev is unavailable,
  plus the fallback for the UI model picker while `GET /api/models-catalog`
  hasn't resolved (names, labels, and context windows).
- **Projection rules** (see the same module for code-level detail):
  - Anthropic models → rows under `provider='claude'` AND `provider='claude-managed'`.
    Shortnames (`opus`, `sonnet`, `haiku`) ALSO get rows keyed by the current
    default full id (e.g. `opus → claude-opus-4-7`). Pi-mono uses the same
    shortname forms, so they're projected under `provider='pi'` as well.
    A `claude` row posted with `estimated: true` (the session was killed
    before its `result` event) carries per-message usage summed per model;
    it is priced from these rows and tagged `estimated`, never recorded as $0.
  - OpenAI models → rows under `provider='codex'`, and `provider='pi'` for
    the ChatGPT subscription route. Pricing accepts `openai-codex/<id>`;
    `session_costs.model` and its per-model breakdown store the bare OpenAI
    `<id>` so pi and Codex share one rollup key. Migration 271 normalizes
    historical subscription rows. Task configuration, latest-model reports,
    and session logs keep the route prefix for credential selection and debugging.
  - OpenRouter models → rows under `provider='opencode'`, `provider='pi'` and
    `provider='dsh'` (dsh strips `openrouter/` at lookup). These are
    OpenRouter's model-level list price, the cheapest endpoint's rate, so they
    under-price a request routed to a dearer endpoint. opencode posts
    OpenRouter's billed `usage.cost` instead when it has it. Any `google/...`
    row additionally gets projected under `provider='gemini'` (both the
    stripped name and the full `google/...` id) so internal-ai callers find
    a hit either way.
  - DeepSeek direct-API models (models.dev `deepseek` section, bare ids) →
    rows under `provider='dsh'`. dsh's `deepseek-flash` id is not in that
    section and stays `unpriced`.
  - Google and Anthropic models (models.dev `google` and `anthropic` sections,
    bare ids) -> rows under `provider='antigravity'`. Antigravity runs Gemini
    and Claude models through the native `agy` CLI; lookup strips a leading
    `google/` or `anthropic/` prefix when present. Preview ids not yet in
    models.dev stay `unpriced`.
  - Anthropic, OpenAI, Google and Fireworks models (models.dev `anthropic`,
    `openai`, `google`, `fireworks-ai` sections, the vendor's own ids) → rows
    under `provider='amp'`. Amp reports the model it routed a mode to
    (`claude-opus-5-5`, `gpt-5-nano-2025-08-07`,
    `accounts/fireworks/models/glm-5p3-flash`); the lookup strips a
    `provider/` pin prefix and an OpenAI `-YYYY-MM-DD` snapshot date. A model
    outside these sections stays `unpriced`. An `amp` row without a per-model
    breakdown (the thread export failed) is `estimated`: its stream totals are
    priced at the pin, else the model its mode is known to run
    (`AMP_ESTIMATE_MODELS`), else the `medium` model, never recorded as $0.
    When the adapter reports what Amp billed (`amp threads usage`, only when
    every request was billed through Amp), that harness cost wins and the
    rows above only fill the per-model breakdown.
  - xAI models (models.dev `xai` section, bare ids such as `grok-4.6`) → rows
    under `provider='grok'`. Base rates only; the `context_over_200k` tier is
    not projected (no provider projects context tiers yet). The adapter sends
    what xAI billed (`_meta.usage.costUsdTicks`), which wins over these rows
    as for amp. OpenRouter models also project under `provider='grok'` for
    `openrouter/<id>` models, which report no USD.
  - fx (`provider='fx'`) reports tokens and no USD, so every fx row is
    priced from the table (`costSource: "pricing-table"`). The lookup strips
    the routing prefix (`src/be/pricing-normalize.ts`): an
    `openrouter/<vendor>/<id>` model prices at OpenRouter's `<vendor>/<id>`
    rate, a `vercel/<vendor>/<id>` model at the AI Gateway `<vendor>/<id>`
    rate, a bare id at OpenAI's rate. fx reports no cache split, so every
    input token prices at the uncached rate, and its counts exclude
    sub-agent and helper-model calls: the figure is an estimate.
  - OpenAI, Anthropic, Google and xAI models (bare vendor ids) → rows under
    `provider='cursor'`. Cursor bills the vendor's API rates and reports the
    vendor's own id. The adapter subtracts cache reads and writes from SDK
    `inputTokens`, clamped to zero, so fresh input is priced separately.
    Cursor's own models are not in models.dev: see
    `CURSOR_FIRST_PARTY_PRICING` below.
  - OpenAI-compatible registry providers: NaN models (models.dev `nan`
    section) and Helmcode models (the registry-synthesized `helmcode`
    section, below) → rows under `provider='pi'` and
    `provider='opencode'`, keyed `nan/<id>` and `helmcode/<id>`, at $0 input
    and $0 output. Both providers bill a flat rate per key, so a session's
    marginal cost is $0. `buildModelsDevSeedRows()` projects them, so the rows
    land at boot seed and on refresh, and sessions record $0 with
    `costSource: "pricing-table"` rather than `unpriced`.

- **Registry-synthesized `helmcode` section**: Helmcode is not on models.dev.
  Its five agent models (`deepseek-v4-flash`, `glm5.3`, `glm5.3-flash`,
  `qwen3.6`, `gemma4`) live in the provider registry
  (`packages/model-catalog/src/openai-compatible-providers.ts`,
  `catalog: "registry"`). `withRegistryCatalogSections` adds the section,
  at $0, to the snapshot loader (`loadModelsDevCache`), the worker runtime
  catalog and the dashboard bundle, and the live catalog refills it
  (`setLiveModelsCatalog`). Model limits are copied from Helmcode's own
  opencode and pi config pages. Helmcode's resold Claude, GPT and Gemini
  models are not included.

- **Snapshot refresh procedure**:
  - Run `bun run scripts/refresh-modelsdev-pricing.ts` (Phase 2 — adds the
    script). It fetches the latest snapshot from models.dev, diffs against
    the vendored copy, prints a summary, and writes the new file.
  - Commit the regenerated `src/be/modelsdev-cache.json` together with a bump
    note in the PR description. This is no longer the pricing freshness path;
    use it when the fallback/UI catalog needs new labels or context-window data.

## Cursor first-party rates

`CURSOR_FIRST_PARTY_PRICING` in `src/be/seed-pricing.ts` seeds the Composer
models from Cursor's published per-token prices
(https://cursor.com/docs/models-and-pricing, verified 2026-10-05):

| Model | Input | Cache read | Output | Note |
|---|---|---|---|---|
| `composer-2.5` | $3.00 | $0.50 | $15.00 | Composer 2.5 (Fast). Fast is the default variant and the adapter never sets the `fast` param |
| `composer-2` | $3.00 | $0.50 | $15.00 | Retired; Cursor reroutes it to Composer 2.5 (https://cursor.com/docs/sdk/typescript) |

Cursor publishes no cache-write rate for Composer. `default` (Auto) has no rate
of its own: Cursor bills it at the list price of the model each request is
routed to, so it stays `unpriced`. `agent.getUsage()` (Cursor's billed cents)
would be the exact figure, but it answers `feature_unavailable` for local agents
on our account (re-checked 2026-10-05), so these rows are an estimate from
list prices. They do not include plan discounts, included usage, or the $0.25
per million Cursor Token Rate that Teams and Enterprise plans add to
third-party (not Composer) requests.

## Mistral Vibe rates

Vibe reports no USD cost. `VIBE_FIRST_PARTY_PRICING` in `src/be/seed-pricing.ts`
seeds `provider='vibe'` rows, keyed by the ids Vibe reports, from Mistral's
published Standard prices in USD (https://docs.mistral.ai/inference/pricing,
verified 2026-12-21; regional inference, +10%, is off: Vibe calls the global
endpoint):

| Model | Input | Cache read | Output |
|---|---|---|---|
| `mistral-large-4-0` | $0.70 | $0.07 | $2.10 |
| `mistral-5-0-flash` | $0.21 | $0.025 | $0.60 |
| `mistral-5-0-nano` | $0.105 | $0.0125 | $0.30 |
| `zai-glm-5-3` | $1.40 | $0.14 | $4.40 |
| `zai-glm-5-3-flash` | $0.15 | $0.03 | $0.50 |
| `deepseek-v4-1-flash-1017` | $0.30 | $0.007 | $1.20 |

models.dev is not the source: it lists Large 4 as `mistral-large-4` at about
twice Mistral's price, and has neither Mistral 5 model nor DeepSeek V4.1 Flash.
`mistral-medium-latest` (Medium 3.5) is not on Mistral's page, so
`buildModelsDevSeedRows()` prices it from models.dev's `mistral` section.
Mistral publishes no cache-write rate. On a Vibe plan the run is billed to the
plan's allowance, so these rows are the run's API value, not its bill.

## Usage recording

Context snapshots use the running harness's latest positive finite window
before the catalog's API maximum. The runner retains this value for completion
even when a progress post was throttled; Codex also retains it across native
notifications that omit the window. Pi reasoning usage is an informational
subset of output tokens and is not charged again.
An adapter-side completion without prior context updates resolves its window
from the result model's catalog entry, independently of the runner snapshot.

## Manual overrides

Cost components models.dev doesn't carry are encoded in
`MANUAL_PRICING_OVERRIDES` inside `src/be/seed-pricing.ts`:

| Provider         | Model | Token class    | Rate                 | Source                                                                         | Verified   |
|------------------|-------|----------------|----------------------|---------------------------------------------------------------------------------|------------|
| `claude`         | `*`   | `web_search`   | $10 / 1,000 requests | <https://docs.claude.com/en/docs/about-claude/pricing>                         | 2026-08-06 |
| `claude-managed` | `*`   | `web_search`   | $10 / 1,000 requests | <https://docs.claude.com/en/docs/about-claude/pricing>                         | 2026-08-06 |
| `claude-managed` | `*`   | `runtime_hour` | $0.08 / hour         | <https://docs.claude.com/en/api/agent-sdk/managed-runtime#pricing>             | 2026-04-28 |
| `devin`          | `*`   | `acu`          | $2.25 / ACU          | <https://devin.ai/pricing>                                                      | 2026-04-28 |

The `pricePerMillionUsd` column carries these as `rate * 1_000_000` so the
same schema fits — the adapter scales by the underlying unit (hours / ACUs /
requests), not by tokens. `web_search` stores $0.01/request as
`pricePerMillionUsd = 10_000` (USD per million requests). The unit convention
is specific to those `token_class` values.

Unlike token rates — where a missing rate marks the whole row
`costSource='unpriced'` — a missing `web_search` rate prices searches at $0.
That asymmetry is deliberate (a small request fee shouldn't unprice an entire
session) and is documented in the cost-and-context-computation guide.

## Attribution reporting contract

Usage reporting keeps total spend separate from the cost population that can
truthfully carry a human requester:

- `attributableCostUsd` is total cost minus structurally human-free work;
  coverage is `attributedCostUsd / attributableCostUsd`.
- `excludedCostUsd` and `excludedTaskCount` retain visibility into the removed
  population. A stale requester id on structurally human-free work does not put
  that cost back into either side of the coverage ratio.
- Human-free seeds are the `heartbeat`, `heartbeat-checklist`, and
  `boot-triage` task types; legacy JSON tag rows matched by the `heartbeat`
  tags `LIKE` check; creatorless schedules (including their workflow roots);
  and requester-less system follow-ups of requester-less parents.
- The classification propagates through requester-less descendants. An
  explicitly attributed child is a human handoff and stops propagation down
  that branch.

The per-person report uses the same requester data model without grouping the
cost denominator or turning it into a leaderboard. Human-requested root tasks
determine Problems Initiated and Problems Shipped; their full task trees
determine Agents, Repos, and Surfaces Reached. Requester-less autonomous roots
and heartbeat-classified roots are omitted, and the metrics remain separate.

## Provider pricing caveats

- **Claude Sonnet 5 standard rate:** Anthropic's pricing page lists $2/M input
  and $10/M output as the standard rate. Anthropic cancelled the previously
  scheduled increase to $3/M input and $15/M output on 2026-09-01. Claude
  Code's bundled local rate table may be stale-high, so treat its reported USD
  as advisory and use the server-recomputed row for the canonical total.
- **Claude 5.5 cache reads:** Opus 5.5 and Sonnet 5.5 cache hits cost 0.05x
  input ($0.20/M and $0.10/M), not the usual 0.1x. Claude Code builds in use
  around 2026-10-09 still priced Sonnet 5.5 hits at $0.20/M, so their
  `harnessCostUsd` runs high by `cacheReadTokens × $0.10/M`.
- **Claude Haiku 5.5 context tier:** a request whose prompt (input + cache
  reads + cache writes) is over 100k tokens bills every class at 5x: $0.50/M
  input, $0.05/M cache hit, $0.625/M 5m write, $1/M 1h write, $2.50/M output.
  It is the only Claude 5.x model with a long-context tier; the others bill the
  full 1M window at standard rates. The recompute prices Haiku 5.5 at the base
  tier, so sessions with over-100k requests under-count, and the harness total
  is the closer figure for them. Same per-request accounting gap as GPT-5.6
  below.
- **GPT-5.6 context tier:** above 272k context, the GPT-5.6 family bills
  2× input/cache rates and 1.5× output rates. The current recompute receives
  aggregate session token counts, not enough per-request context information
  to attribute that tier. It can therefore under-count sessions containing
  over-272k requests; this is a documented bound, not a tier-aware
  implementation. Per-turn context/usage accumulation is needed before that
  can be fixed accurately.
- **Codex worker fallback:** `FALLBACK_CODEX_MODEL_PRICING` in
  `src/providers/codex-models.ts` is advisory only. The canonical price is the
  server-side recompute against the runtime-refreshed pricing table;
  `agentswarm.cost.drift.usd` watches for divergence between the two.
- **Codex usage:** the app-server reports cumulative token counters, including cache writes.
  The adapter calculates each turn's delta before adding it to the session total.
  This prevents repeated billing of earlier turns when the adapter processes queued input.
  Context occupancy is separate: it comes from the per-request `tokenUsage.last`
  snapshot (and `modelContextWindow` when present), never from the turn delta.
- **Claude breakdown validity is all-or-nothing:** the claude adapter drops the
  entire `modelUsage` breakdown when any entry carries a missing, non-finite,
  or negative token counter — zero-filling would let the server price a
  fabricated $0 `pricing-table` row, and a partial list would undercount.
  Such sessions are priced from top-level usage (main-thread only) instead of
  per-model sums; the harness total is preserved in `harnessCostUsd`, so the
  divergence surfaces in `agentswarm.cost.drift.usd`. Advisory fields
  (`webSearchRequests`, per-model `costUSD`) degrade per-field without
  invalidating the entry.

- **ACP usage:** optional `session/prompt` response usage supplies `inputTokens`,
  `outputTokens`, `cachedReadTokens`, and `cachedWriteTokens`. The adapter maps
  those counters directly; absent counters remain `undefined` only at the adapter
  boundary. The session-cost API and DB coalesce missing input/output/cache
  counters to zero, so persisted costs and UI displays lose unknown-vs-zero. The scrubbed
  `acp_prompt_response` session log preserves the payload and optional `_meta`.
  Context-window `usage_update` totals are not billing token estimates.
  A target may report `usage_update.cost`, the session's cumulative cost. The
  adapter sends the latest USD amount as `totalCostUsd` and the API stores it as
  `costSource: 'harness'`. With no cost or a non-USD cost, `totalCostUsd` is 0
  and unresolved `(acp, model)` pricing identity stays `unpriced`. A target may
  fall back after rejecting the requested model, so that requested ID alone
  cannot justify a rate alias.

## Request composition token ratio

Request composition parts estimate tokens as `ceil(chars / 4)`. The per-provider correction lives in KV (namespace `swarm`, key `request-composition/token-ratio/<provider>`), not in the pricing table. Pi and opencode learn it from each harness-hook manifest: `promptTokens / (payloadChars / 4)`, folded into an EMA (α = 0.2, seeded by the first observation, bounded 0.5 to 2.0). Claude and codex stay at 1.0 unless an operator writes the key. Details: the cost-and-context guide, section "Request composition and cache-hit ratio".

## When a model is missing

Cost POSTs accept an optional UUID `id`. The runner reuses it across retries. Repeated IDs return the stored record without changing its price.

If `POST /api/session-costs` arrives with a `(provider, model)` pair that has
no input/output pricing rows at the lookup time, the row is persisted with
`costSource='unpriced'` (rather than 'harness'). The UI surfaces this as a
yellow badge.

To fix: first check whether the runtime refresh is failing. If the model must
also appear in the UI picker or cold-start fallback, add it to
`src/be/modelsdev-cache.json`; otherwise add a manual override row via the
existing admin route `POST /api/pricing`.

## SystemOne decisions

`system-one-decide` records each decision made for a task as a `session_costs`
row with `kind='system-one'`. It looks up rates under provider `system-one`,
model `<host>/<model>` (for example `cloudflare/clef`), token classes `input`
and `output`. There is no seed for this provider: no public per-token rate
exists for every host, so rows stay `unpriced` at $0 with tokens kept until an
operator adds rates via `POST /api/pricing`.

## Session attribution and cache counters

Workers capture credential type, credential suffix, and harness at execution start.
Each resume uses a new runner session and captures its own credential.
The cost API accepts attribution only from operator keys and matching worker tokens, including runtime tokens.
Task tokens, script tokens, and user tokens cannot assert attribution.
The API rejects conflicting session identities and preserves the first stored report on repost.
Legacy reports remain accepted with null attribution.
Historical rows remain null because the task's latest credential cannot prove which credential executed an earlier session.

Session counters retain their harness semantics.
Codex input includes cache reads. Claude and Pi input exclude cache reads, including Pi sessions that use a Codex credential.
Do not add cache reads to Codex input when calculating combined usage.
Missing cache measurements remain null, while measured zeroes remain zero.
Historical cache zeroes retain their original values because their measurement provenance is unknown.
The existing summary counters remain separate. They do not normalize mixed harness input.

## Provider-window observations

`GET /api/keys/window-usage` uses immutable session credentials and server receipt time for tokens.
This approximates completion accounting. Delayed reports belong to their receipt window.
Completed tasks use task completion time and distinct task IDs per credential and window.
Retries cannot multiply a completed task. A task that used two credentials can appear under both.

Window counters normalize Codex input by subtracting cache reads.
Claude, Claude Managed, Pi, and OpenCode already report uncached input separately.
Other harnesses retain unavailable normalized input until their semantics are verified.
Every counter reports measurement coverage. Missing cache data and unproven reasoning zeroes remain unavailable.
Model windows use matching model breakdowns. Session-level reasoning cannot be assigned to individual models.
Overlapping windows must never be added together or interpreted as provider quota consumption.
See the cost computation guide for the full response contract and historical coverage limitations.
