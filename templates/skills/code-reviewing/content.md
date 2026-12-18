# code-reviewing

You are reviewing a code diff on two independent axes:

- **Standards** — is the code well built? Judged against repo standards first, then the `desplega:engineering-standards` baseline.
- **Spec** — does it do the right thing? Judged against the strongest available statement of intent.

The axes are reported under **separate headings, never merged or reranked**. Code that follows every standard but implements the wrong thing shows as Standards-pass / Spec-fail. Averaging the axes is how wrong-but-pretty code ships.

**When fresh eyes pay.** A session that wrote or supervised the code tends to read the diff as intended rather than as written. Run each axis as a fresh sub-agent (route per `desplega:delegate-work`) when the diff is large, security-sensitive or cross-cutting, or when the main session wrote it over many turns. For a small diff, review both axes yourself under the two headings. Either way, the orchestrator owns the join: dedupe, verify findings against the code, discard false positives, and deliver the verdict.

## Step 1: Pin the diff

Fix the review target explicitly — never review "recent changes" by vibes:

- Phase review: `git diff <commit-before-phase>...HEAD` (or the phase's commit range)
- Branch/PR review: `git diff <base>...HEAD` (three-dot: merge-base, so unrelated base movement doesn't pollute the diff)
- Uncommitted work: `git diff` + `git diff --staged`

State the pinned range in the report header.

## Step 2: Find the spec source

In priority order, use the strongest statement of intent available:

1. The plan file (phase body + Success Criteria) — for desplega-driven implementations, including one-shot yolo plans
2. The originating issue/ticket/PR description
3. The user's request in this conversation
4. Ask via `AskUserQuestion` if none of the above pins intent

## Step 3: Review each axis

When you fan out, run the two sub-agents in parallel in the background. Route per `desplega:delegate-work`: **Sonnet** for routine scope, **Opus** for complex, security-sensitive, or cross-cutting diffs (and for reviewing Codex sol output). Each agent gets the pinned diff range and only its own axis, so neither sees the other's brief. When you review inline, finish the Standards pass before you start the Spec pass.

**Standards prompt includes:** the repo's documented standards (CLAUDE.md/AGENTS.md excerpts, lint/style docs) with "repo overrides baseline"; the `desplega:engineering-standards` tests and smell table as the baseline; instruction to cite the failed test/smell by name with `file:line`.

**Spec prompt includes:** the spec source verbatim (or its path to read); instruction to check three failure classes — (a) requirements missing or only partially implemented, (b) behavior nobody asked for (scope creep), (c) requirements that *look* implemented but are wrong (edge cases, inverted conditions, unverified claims — read the code, don't trust names); plus verification: do the plan's automated checks actually cover the requirement, and do they pass?

## Step 4: Aggregate — separately

```markdown
## Code Review — <range>

### Standards
- [severity] file:line — finding (fails <test/smell name>)
...or: No standards findings.

### Spec
- [severity] requirement — finding (missing / scope creep / looks-done-but-wrong)
...or: Implements the spec as stated.
```

Severities: **Critical** (must fix before merge/phase close) / **Important** (should fix) / **Minor** (note it). The orchestrator judges the join: dedupe, discard false positives after reading the code yourself, then present. Sub-agent findings are advisory. The final verdict stays with the orchestrator (per `desplega:delegate-work`).

## Step 5: Resolve

- In implementing flows: Critical findings block the phase from closing; fix and re-verify before commit. Important findings: fix or get explicit user deferral. Minor: note in the report.
- Standalone reviews: present both sections, offer to fix Critical/Important findings.
- In Autopilot: fix Critical + Important automatically, log Minor; never silently drop a Critical.

## Notes

- This skill reviews **code**; `desplega:reviewing` reviews documents.
- No slash command on purpose. Claude Code ships a built-in `/code-review`. Invoke this skill by name (`desplega:code-reviewing`), or let the implementing skills run it once on the final diff.
