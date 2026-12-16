# Seeding the built-in catalog

The API installs built-in scripts, skills, workflows, and schedules through the extension installer on every boot.
The embedded catalog groups them into six built-in extensions.
See [Built-in extensions](./extensions.md#built-in-extensions) for package names, adoption, recovery, and rollback.

## Built-in installation

`src/be/extensions/builtin-catalog.ts` composes bundles from the existing embedded sources and `builtin-groups.ts`.
`src/be/extensions/builtin-install.ts` installs them in dependency order.
It reconciles package content while preserving operator settings and independent replacements.
It reports created, updated, unchanged, replaced, retired, deferred, and failed counts by package and kind.
Repeated boots recheck live state and retry incomplete work.

The four content seeders no longer write scripts, skills, workflows, or schedules.
Their source modules retain embedded content, parsers, enablement gates, and read-only legacy comparison helpers.
The generic framework in `src/be/seed/` remains available for imports and independent storage provisioning.
Do not register a content writer there to bypass extension adoption or ownership.

### Versioning rule (pristine vs user-modified)

The installer tracks package fields in `extension_assets`. Operator settings remain outside that comparison.

| Live state | Action |
|---|---|
| No row and no replacement reservation | Create the selected asset under the built-in policy. |
| Verified legacy content, metadata, scope, and ownership | Adopt the original ID and preserve operator settings. |
| Managed row matches its recorded package content | Apply changed package fields and preserve operator settings. |
| Edited package content, uncertain history, or an unrelated same-name row | Preserve a replacement without automatic writes. |
| Existing replacement | Preserve it even if its content later matches the package. |

Legacy `seed_state` digests remain comparison evidence for pending adoption. They do not prove metadata or scope by themselves.
Scripts require verified description, intent, signature, schema, and filesystem settings as well as source.
The installer adopts the old `procmem-mine` prototype only if its source matches the known digest and its metadata matches the v2.17.3 release.
It preserves other copies. Older copies can omit `ok` and leave Dreaming without a measurement. Review the copy before restoring the package script.
Only global scripts and ownerless swarm skills qualify in their intended scope.
Conflicting ownership blocks adoption.

Schedule timing, parameters, worker selection, and model selection remain local.
Workflow input, parameters, enablement, cooldown, triggers, description, directory, repository, and key remain local.
New workflow input defaults fill missing keys. Existing values take precedence.
Skill enablement and script keys remain local.
Read `managedBy.operatorFields` for the exact writable fields.

The installer preserves legacy seed records. Those records alone do not make an image-only rollback safe.
Follow the [database restoration procedure](./extensions.md#rollback-to-the-previous-image) before enabling old dispatch.

## Embedded scripts: `src/be/seed-scripts/`

```
src/be/seed-scripts/
  index.ts            # SEED_SCRIPTS manifest and legacy comparison data
  catalog/<name>.ts   # one real TypeScript file per script (the runtime source)
```

Each `catalog/<name>.ts` is a normal swarm script — `export default async function(args, ctx)`
plus an `export const argsSchema` (Zod) for validation/introspection. `index.ts`
text-imports each file so the source ships embedded in the compiled API binary.

The built-in installer checks imports, types, signatures, and argument schemas before committing asset writes.
Legacy script digests cover source only. Managed extension hashes also cover package metadata.

## How it is applied

The API runs the built-in installer on every boot, without a test-only switch.
`bun run seed:scripts` retains its name and runs selected built-ins plus storage provisioning through the same path.
It honors `DATABASE_PATH`, reports failures, and exits unsuccessfully when installation or provisioning fails.
Use the command against the intended database with its matching configuration.
The CLI stops before installation if it cannot load the secret registry for log redaction.
The API logs a warning and continues in that case. Only the API initializes the role catalog.

| Flag | Default | Effect |
|---|---|---|
| `SEED_SCRIPTS_ENABLED` | `true` | Select scripts for creation, adoption, and updates. |
| `SEED_SKILLS_ENABLED` | `true` | Select skills for creation, adoption, updates, and verified retirement. |
| `SEED_WORKFLOWS_ENABLED` | `true` | Select workflows for creation, adoption, and updates. |
| `SEED_SCHEDULES_ENABLED` | `true` | Select schedules for creation, adoption, and updates. |
| `SEED_AUTOMATIONS_ENABLED` | `true` | Allow new eligible workflows and schedules to start enabled. |

A false kind flag skips that kind without changing existing rows. It does not remove package locks.
Suppressed kinds remain pending for adoption. Later selection resumes their work.
Missing targets from suppressed script or workflow kinds defer dependent schedules. The installer retries on later boots.
The automation flag requires template opt-in, no required integration or parameter, and no recommendation to remain disabled.
It never changes existing enablement.
Saved global configuration takes precedence over deployment values. Restart the API after changing any of the five flags.

`agentFsProvisionSeeder` remains independent and runs once per boot or CLI invocation.
It provisions configured shared storage even when all four content kinds are disabled.

## Adding a script

1. Add `src/be/seed-scripts/catalog/<name>.ts` — the script source. It may only
   import `zod` (and `swarm-sdk` / `stdlib` types); see the script SDK in
   `src/be/scripts/typecheck.ts`.
2. Text-import it in `src/be/seed-scripts/index.ts` and add a `SEED_SCRIPTS`
   manifest entry. Write a keyword-rich `description` + `intent` — they power
   `script-search` ranking.
3. Assign the script to one extension in `packages/extensions/src/builtin-groups.ts`. Run `bun run check:builtin-extension-groups`.
4. Run `bun run test:root -- src/tests/seed-scripts.test.ts` for catalog type checks, including compiled mode.
5. Run `bun run e2e --only builtin-extensions-fresh,upgrade-builtin-extensions` for creation, adoption, and updates.
6. Repeat those scenarios with `bun run e2e --engine postgres --only builtin-extensions-fresh,upgrade-builtin-extensions`.

## Grouping seeded assets

Add each new seeded script, skill, workflow or schedule to one group in `packages/extensions/src/builtin-groups.ts`.
Keep each schedule with its target. A workflow can use scripts from its own group or from `swarm-core`.
Keep names that code and default prompts require in `swarm-core`.
Declare external prerequisites with their exact scope. A workflow that lacks a prerequisite must stay disabled.
Run `bun run check:builtin-extension-groups --print` to validate the catalog and inspect the assignments.

## Adding a new built-in asset kind

Extend the extension manifest, validation, preflight, ownership adapter, install policy, and composer together.
Add upgrade coverage for both database engines. Do not add a separate boot writer.

The `catalog/` directory is excluded from Biome (`biome.json`) — the authoritative
gate for script source is the script-runtime typecheck, not the host repo's lint
rules. The files are still covered by `tsc` and the seed-scripts test.

## Live star-history SVG pages

The `star-history-refresh` seed uses the original chart renderer extracted into
`src/be/seed-scripts/catalog/star-history-renderer.ts`. The CLI generator imports
that same module (Node 22.18+ supports its erasable TypeScript); the seed manifest
inlines it into the script source because the sandbox permits no local imports.

Arguments: `{dryRun: true}` fetches and renders without publishing pages.
`{authenticated: false}` uses unauthenticated GitHub requests; the default uses
the `GITHUB_TOKEN` credential binding at `api.github.com`, in a request header only.
Both paths use per-page ETags. A failed/incomplete fetch retains the entire prior
series in KV namespace `star-history:desplega-ai/agent-swarm`, key `series`.
Without a cached series, failure publishes nothing. The result exposes `stale`
and `fetchedAt`; cached data does not acquire a false fresh timestamp.

After SVG support deploys, run `{dryRun: false}` twice under the intended schedule
creator and verify identical page IDs and `apiUrl` values. The fixed slugs are
`star-history-light` and `star-history-dark`. Public images use
`<PUBLIC_MCP_BASE_URL (or MCP_BASE_URL)>/p/<page-id>`, not the SPA `/pages/<id>` URL.
The MCP tool upserts by `(agentId, slug)`. Script schedules execute as
`createdByAgentId` (fallback `schedule`), so a Lead-created schedule publishes
Lead-owned pages, which differ from worker-owned test pages. Keep that creator
identity stable and avoid overlapping refresh runs.

The page content type is exactly `image/svg+xml`. Public responses retain raw SVG
bytes, cache for 1800 seconds, and include nosniff and a sandboxed CSP with
`default-src 'none'; style-src 'unsafe-inline'`. Protected SVGs retain the
normal page access gate and use `private, no-store`.

The live pages are published and Lead-owned:

- Light: https://api.desplega.agent-swarm.dev/p/4b5cdc17c45e4a63845fb0a71ed9609c
- Dark: https://api.desplega.agent-swarm.dev/p/e3473addceb348c0bed6cb93bd5aa532

The hourly schedule `star-history-refresh-hourly` (id
`3ef2c51c-5d21-4c1b-a19b-fd10d0c57022`) runs at `23 * * * *` UTC with
`targetType: "script"`. The schedule must stay created by Lead
`d454d1a5-4df9-49bd-8a89-e58d6a657dc3`: script schedules execute as
`createdByAgentId`, and pages upsert by `(agentId, slug)`. A different creator
mints new page ids and silently breaks the README embed.

## Verify a catalog change

Keep `scripts/e2e/fixtures/builtin-inventory.v1.json` as the original capture from both databases.
For each intended change, verify the original digest in `scripts/e2e/scenarios/builtin-extensions-fresh.ts`.
Record the expected byte length and SHA-256 digest of the new embedded content there.
For skills, use the rendered Markdown with frontmatter and the active SQL dialect.
Compare both database results before accepting a new digest.
Run `bun run e2e --only builtin-extensions-fresh` and repeat with `--engine postgres`.

The CLI leaves embeddings for the next API startup. Only the API runs the embedding maintenance job.
