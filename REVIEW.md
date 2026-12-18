# Reviewing agent-swarm PRs

Repo-specific rules for the reviewer. Severity (Block, Hold, Nit), tiers, dimensions and the review format live in the `review-rubric` skill. This file adds rules, never severities. Cite every finding with `file:line`.

A broken invariant below is a Hold: the PR leaves the auto-merge lane and waits for a human merge. The approach gate judges fit against the invariants.

## Architecture invariants

1. Core models (tasks, agents, schedules, DB tables, public API) stay harness-neutral. Provider specifics live in `src/providers/` or a generic field like task `metadata`.
2. A new core column, table or API field needs a generic name and a second plausible consumer.
3. One PR, one behaviour. Over 400 code lines ⇒ split, or a signed-off design.
4. A new runtime dependency or vendor SDK in core needs a reason in the PR body.
5. **Existing mechanism first.** Before new core code, check extension hooks, workflows, scripts, skills and generic fields like `metadata`. The PR body says which ones were checked and why they don't fit.
6. **Migrations need a reason.** A PR with a migration has a "Why a migration" paragraph: what data, why an existing column or `metadata` won't do, how to roll back.
7. **E2E covers the case; unit tests are the exception.** Every behaviour change has an E2E test that exercises the changed case. Unit tests only for pure logic E2E cannot reach. A new unit test that duplicates E2E coverage is a nit with "delete it".
8. **Recordings show the feature, Loom style.** Start from the user's trigger and end at the outcome, for example a Slack message through slack-mock and the agent's reply. A recording of toggling a flag or a settings page does not count.

Code lines: added + deleted, excluding tests, e2e specs, fixtures, docs, lockfiles and the generated files under Skip.

## Skip

Do not review generated or vendored files line by line: `openapi.json`, `docs-site/content/docs/api-reference/**`, `templates/skills/*/SKILL.md`, `src/be/seed-skills/bundled-files.generated.json`, `src/scripts-runtime/types/*.d.ts`, `claude-mod/vendor/**`, `bun.lock`, and the vendored ai-toolbox skills listed in `templates/ai-toolbox.manifest.json` (review those upstream). Check only that the generator ran.

## Tests (root `src/`)

Invariant 7 sets the bar. A behaviour change with no E2E that exercises the changed case is a Hold. This section covers root `src/` only; `apps/ui/` and `apps/evals/` are out of scope for now. Documentation-only, configuration-only and dependency-bump PRs are exempt.

Before adding or changing a root `src/` test, answer all four questions:

- What observable behavior, invariant, or independent contract does it protect?
- What credible regression would make it fail?
- Why would existing coverage miss that regression? Give each contract one primary test owner at its strongest boundary. Another layer needs a distinct risk the owner cannot reach. Prefer extending a table-driven case or shared fixture over a near-duplicate.
- Does it need a production seam (export, flag, wrapper, or injection hook) that no production caller needs? If so, move the test to the real boundary.

A regression test must fail on the pre-fix code for the intended reason and pass after the repair. A regression test that never demonstrably failed does not prove the fix.

## Junk tests

A test that matches one of these patterns is a nit: "delete it".

- Assertion-free coverage probes.
- Self-comparisons and identity copiers.
- Copied fixtures, inventories, manifests, or export lists.
- Exact source, import, or string greps.
- Private predicate or call-shape tests duplicated at real boundaries.
- Duplicate invocations of the same contract.
- Provider-local replays of shared helpers.
- Tests whose only purpose is preserving test-only exports, globals, or wrappers.
- Dead production code whose only callers are tests.
- Expected values produced by the helper or renderer under test.
- Mocks that implement the asserted behavior, or one identical mock standing in for different APIs.
- Fixtures that supply the receipt, admission, or callback ordering the owner should produce, or persistence asserted against a store the path never writes.
- Capability tests that restate declared flags instead of exercising the delivery or acknowledgement the flag promises.
- Negative controls that pass for an unrelated reason, such as denial from a different guard or a rejection the production path never reaches.
- Test names or fixtures that promise more than the input exercises.

## Migrations

CI owns ordering: `scripts/check-migration-conflicts.sh` fails on a shared or stale ordinal, an edited applied migration, and a Postgres ordinal without its pair. A red run is a maintainer action, not a finding.

Review what CI cannot see:

- The "Why a migration" paragraph (invariant 6).
- A migration or backfill that drops or rewrites existing data.
- After a renumber or a merge of `main`, stale ordinal references in comments, types and docs.
