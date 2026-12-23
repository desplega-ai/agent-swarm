# Skills — authoring and delivery

How a skill reaches an agent, which path to use, and what CI enforces.

## The four delivery paths

They are **not** interchangeable. Pick deliberately.

| # | Path | Source | Reaches agents by | Use when |
|---|---|---|---|---|
| 1 | **Seeded** ⭐ | `templates/skills/<name>/{config.json,content.md,files/}` | Embedded into the API binary at build time → written to the DB at boot → synced to every harness skill tree | Default for anything the swarm owns |
| 2 | **Baked** | `plugin/{commands,agents,pi-skills}/` or pinned `npx skills` installs in `Dockerfile.worker` (`plugin/skills/` is retired) | Copied or installed into the worker image | Only for harness-specific commands/agents, Pi-only skills, or third-party skills version-locked to a CLI in the image (currently `agent-fs`) |
| 3 | **Remote-installed** | a `SKILL.md` at a path the integrations catalog points at | `skill-install-remote` fetches `<templatePath>/SKILL.md` from GitHub raw, on demand | Optional per-integration skills the operator opts into |
| 4 | **Public operator** | `skills/<name>/SKILL.md` and `references/*.md` | `npx skills add desplega-ai/agent-swarm` installs into the operator's coding agent | Installing, deploying, operating, and using the swarm. Never seeded or baked. |

**For worker skills, prefer path 1.** Seeded skills are live-updatable without an image rebuild, listed by the skills API, editable in the UI, per-agent toggleable, and version-tracked with user-edit preservation. Baked skills have none of that.

> The `swarm-docs` skill body carries a generated docs index between the `docs-index` markers in its `content.md`. Edited a docs page's frontmatter, or added, moved or removed a page? Run `bun run build:docs-index` and commit the result. CI (`bun run check:docs-index`) rejects drift. [build-docs-index.ts](../scripts/build-docs-index.ts) validates the `agent` frontmatter and owns the accepted fields.

> Paths 1 and 3 can coexist in the same directory. In that case, `SKILL.md` is a **generated artifact** of `config.json` + `content.md`; never hand-edit it. Run `bun run build:skill-md` and commit the result. CI (`bun run check:skill-md`) rejects drift.

## Public operator skills

Keep `skills/agent-swarm/SKILL.md` valid and `skills/` nonempty. If priority discovery finds no public skill, the installer recursively scans the repository and exposes internal skills.

Public skills use absolute GitHub blob or documentation URLs because installed copies exist outside the repository. The skill must instruct agents to re-fetch current files from `main` before acting. Place long procedures in `references/*.md`.

The same skill is exposed as a harness plugin through the descriptor files at the repository root: `.claude-plugin/plugin.json` + `marketplace.json` (Claude Code), `.codex-plugin/`, `.cursor-plugin/`, `.devin-plugin/`, `.kimi-plugin/`, `gemini-extension.json`, and `.agents/plugins/marketplace.json` (Antigravity / Factory Droid). Every descriptor points at `./skills/`, so the plugin contains exactly the operator skill and nothing from `plugin/`. Their `version` fields must equal `package.json`; `bun run prepare-release` rewrites them and `bun run check:plugin-versions` gates drift in the Repository Checks job.

Run `bun run check:operator-skill` after changing public skills or their referenced files. Merge Gate checks frontmatter, tracked GitHub targets, and documentation URLs through HEAD requests with two retries. It also checks bundled reference files.

Verify discovery from a scratch directory:

```bash
npx -y skills@latest add <worktree-path> --agent claude-code -y
```

The installer must report exactly one skill named `agent-swarm`. It must copy the bundled references too.

## The rule that matters

**One skill name must not be both seeded (1) and baked as a skill.**
`plugin/skills/` is retired for skills; `plugin/commands/`, `plugin/agents/`,
and `plugin/pi-skills/` remain baked image assets.

When both delivery paths write `~/.claude/skills/<name>/SKILL.md`, the DB copy
wins at runtime, so the baked content is silently discarded — and then
`writeSkillsToFilesystem` drops a `.swarm-managed` marker, after which
`reconcileManagedSkillFiles` deletes any file in that directory with no
`skill_files` row.

This is not hypothetical. `artifacts`, `kv-storage` and `pages` each existed in both paths with different content. Agents were served the smaller version and lost the bundled examples. Enforced by `bun run check:skill-sources`.

## Adding a seeded skill

```
templates/skills/<name>/
  config.json          # name (must equal the directory), description,
                       # runAllSeedersCandidate, systemDefault
  content.md           # the SKILL.md body — NO frontmatter; it is generated
                       # from config.json's name + description
  files/               # optional bundled files → skill_files rows
    examples/foo.ts    # arrives at ~/.claude/skills/<name>/examples/foo.ts
```

1. Create the directory as above.
2. Add **static** text-imports for `config.json` and `content.md` in `src/be/seed-skills/index.ts`, then an entry in `BUILT_IN_SKILL_SOURCES`.
   They must be static: the API runs from a `bun build --compile` binary and `templates/` only exists in the Dockerfile's builder stage, so nothing can be read from disk at runtime.
3. Does the directory already have a `SKILL.md`, or does an integrations-catalog entry point at it? Run `bun run build:skill-md` and commit the generated file. Never hand-edit it.
4. Added anything under `files/`? Run `bun run build:seed-skill-files` and commit `src/be/seed-skills/bundled-files.generated.json`. Never hand-edit that file.
5. Assign the skill to one built-in extension group in `src/be/extensions/builtin-groups.ts`.
6. Run `bun run check:skill-sources`, `bun run check:builtin-extension-groups`, and the skill tests.

### config.json flags

| Flag | Effect |
|---|---|
| `runAllSeedersCandidate: true` | Seeds it. Without this the template is inert — an on-demand catalog entry only. |
| `systemDefault: true` | Installs it for **every** agent. Any `scope='swarm'` skill already reaches all agents with no `agent_skills` row; this additionally marks it as a default. |

### Bundled-file constraints

- **Text only.** `skill_files.content` is `TEXT` and the FS writer skips binaries.
- **Executable bits are not preserved** — a bundled `.sh` arrives non-executable.
- Invoke executable-text helpers with their interpreter (for example,
  `bash scripts/codex-exec.sh`), never by relying on a source executable bit.
- Limits (`SKILL_FILE_LIMITS`): 100 files, 500 KB per file, 10 MB total.
- `SKILL.md` is rejected as a bundled path — the body lives on the skill row.

## Skills the system prompt points at

The v2 system prompt (`src/prompts/session-templates.ts`, `src/prompts/base-prompt.ts`)
carries branches and pointers; the reference material lives in skills. These
seeded skills are named by the prompt, five of them with a MUST pointer:

| Skill | Pointer in the prompt | Holds |
|---|---|---|
| `swarm-scripts` | MUST, worker bulk/repeat branch; secrets block | rubric, authoring contract, seed catalog, connections and secrets, `db_query`, script APIs |
| `memory` | MUST, before store/edit/delete | tools, what makes a good memory, scope, dedup, triage, lead promotion |
| `slack-interaction` | MUST, before any Slack post | engine-owned posts, the one-message rule, tools, unknown users, standing orders |
| `code-quality` | MUST, before push/PR/review (repository block) | gh/glab, PR checks, CI loop, merge policy, review rules, review-reply provenance |
| `heartbeat-runbook` | MUST, lead heartbeat checklist | cap policy, lift triggers, checklist and boot-triage steps |
| `swarm-docs` | lead, on demand: a request nothing the lead already has covers, or a where-is-it-documented question (`system.agent.lead.docs`, rendered only when the lead has the skill) | offer rules, page fetch and offline fallback, generated docs index |
| `extension-discovery` | lead, on demand: a request the swarm cannot serve yet, an integration question, or before a new script, workflow or schedule for a recurring need (`system.agent.lead.extensions`, rendered only when the server has the `scripts` capability and the lead has the skill). `getAgentSkills` hides the skill while `AS_FF_MARKETPLACE` is `false` | when to search, one offer at most and before a playbook, how to answer a person, never promise an install |
| `scheduling` | plain pointer | `create-schedule` target types, timing, verify and repair |
| `pages`, `apps`, `agent-fs` | plain pointers (outputs block) | publishing, apps, the shared drive |
| `links` | pointer in the `about` input of `store-progress` | what the swarm links itself, `about` on `store-progress`, `link-add`, how to name each kind |
| `workflow-iterate` | plain pointer (lead) | building workflows |
| `workflow-suggestion` | lead, per task: `task.workflow_suggest` on a person's ask (same gate as the checklist nudge) | when to offer a workflow inside the reply, the `workflow-suggest-scan` call, the `workflow-suggest` KV ledger |

Renaming or unseeding one of these breaks a prompt pointer. Change the template
and the skill in the same PR. Skill descriptions are written as pointers: the
trigger word first, one trigger per branch, no identity the body carries. Each
description costs every agent tokens on every turn (claude and pi load all
descriptions natively), so keep them short.

## Vendored ai-toolbox skills

The source of truth for these seeded skills is
[`desplega-ai/ai-toolbox`](https://github.com/desplega-ai/ai-toolbox), not the
generated directories under `templates/skills/`. The pinned commit, explicit
exclude-list, transform report, and per-output-file SHA-256 hashes live in
`templates/ai-toolbox.manifest.json`. `feedback` is deliberately excluded; all
other `cc-plugin/base/skills/*` directories are discovered on each sync, so new
upstream base skills are included by default. A skill that upstream removes
disappears from `templates/skills/` on the next sync; add its name to
`RETIRED_SEED_SKILLS` in `src/be/seed-skills/index.ts` so existing installs drop
their pristine copy (edited copies are kept).

Re-pin and regenerate with:

```bash
bun run sync:ai-toolbox-skills --ref <sha>
bun run check:ai-toolbox-skills
```

Against the default remote, pass the full 40-character SHA: `git fetch` cannot
resolve an abbreviated one.

Use `--repo <path-or-url>` to source a fetched local clone or a different
transport. Manifest `source` remains the canonical upstream identity; when the
transport differs, `syncedVia` records the local path or sanitized URL identity
used for that sync (URL credentials, query, and fragment data are omitted). The
commit SHA is the immutable content pin in both cases. The sync reads
Git objects at that commit, strips supported frontmatter, drops inert hooks and
`argument-hint` (Claude Code slash-command UI only),
rewrites prose references to skill-relative paths, rewrites executable and
`${CLAUDE_PLUGIN_ROOT}` references to `~/.claude/skills/<name>/...`, and vendors
sibling text files under `files/`. Bundled files get only the exact per-file
rewrites in `PER_SKILL_REWRITE_RULES` (for example `babysit-pr/review-sweep.md`);
any other plugin-root reference in them fails the sync. Executable text is retained but its
executable bit is intentionally downgraded and reported; invoke such helpers
with their interpreter, for example
`bash ~/.claude/skills/delegate-work/scripts/codex-exec.sh`. Binaries and
unsupported frontmatter keys fail the sync. Never hand-edit vendored
`config.json`, `content.md`, or `files/**`; update upstream, re-run the sync, and
commit the manifest and output together.

The sync also clarifies the Codex helper's sandbox-default comment while preserving
every executable line. This exact, guarded comment transform is recorded under
`transforms.bundledCommentRewrites`; the manifest retains the upstream commit and
hashes the transformed output. If the upstream comment changes, review this
transform before re-pinning. Rebuild the seeded bundle after syncing with
`bun run build:seed-skill-files`.

## How versioning works

The generic [versioning rule](./seed-scripts.md#versioning-rule-pristine-vs-user-modified) governs skill updates.
Bundled files contribute to the skill hash, so an edited file receives the same protection as an edited body.

> **Do not change the hash format lightly.** The bundled-file section is appended **only when a skill has files**, so file-less skills hash byte-identically to the pre-bundled-files scheme. If every skill switched format at once, no `seed_state` row written by an earlier release would match, every already-seeded skill would be classified user-modified, and the seeder would silently stop updating them forever. `src/tests/seed-skills-bundled-files.test.ts` covers this upgrade path — keep it passing.

## What CI enforces

The **Generated Files** job runs the checks listed in [ci.md](./ci.md#merge-gate-jobs-pr--main).
[check-skill-sources.ts](../scripts/check-skill-sources.ts) owns the source invariants and names each violation in its diagnostics.
Use the [commands below](#commands) to regenerate artifacts and run the skill tests.

> The job is gated on its **own** change flag, not `lint`/`test`. Neither of those matches `templates/`, so without a dedicated flag a bundled-file-only PR would run nothing but the Docker build and could merge a stale manifest — shipping a compiled API that seeds old or missing files.

## Commands

```bash
bun run check:skill-sources        # source-of-truth invariants
bun run build:skill-md             # regenerate catalog-facing SKILL.md files
bun run check:skill-md             # generated SKILL.md freshness (CI)
bun run build:seed-skill-files     # regenerate the bundled-file manifest
bun run check:seed-skill-files     # manifest freshness (CI)
bun run check:builtin-extension-groups # built-in extension group completeness (CI)
bun run test:root -- src/tests/seed-skills-bundled-files.test.ts \
                     src/tests/system-default-skills.test.ts \
                     src/tests/skill-fs-writer.test.ts \
                     src/tests/skill-sync.test.ts
```

Verify end to end against a fresh DB (`rm agent-swarm-db.sqlite && bun run start:http`) and confirm the skill lands in every harness tree, not just `~/.claude/skills/`.

## Key files

| File | Role |
|---|---|
| `src/be/seed-skills/index.ts` | Catalog + seeder. `BUILT_IN_SKILL_SOURCES` is the wiring list |
| `src/be/seed-skills/bundled-files.generated.json` | Generated — never hand-edit |
| `scripts/build-seed-skill-files.ts` | Manifest generator + `--check` |
| `scripts/build-skill-md.ts` | Generated `SKILL.md` renderer + `--check` |
| `scripts/sync-ai-toolbox-skills.ts` | SHA-pinned ai-toolbox vendor sync + network-free `--check` |
| `scripts/check-skill-sources.ts` | Invariant enforcement |
| `src/be/seed/runner.ts` | Generic pristine-vs-user-modified harness |
| `src/utils/skill-fs-writer.ts` | Writes to all five harness trees; owns `.swarm-managed` reconcile |
| `src/utils/skills-refresh.ts` | Worker-side live refresh (mid-session, no restart) |
| `docker-entrypoint.sh` | Legacy boot sync for simple skills into three trees; the runner owns authoritative five-tree refresh |
