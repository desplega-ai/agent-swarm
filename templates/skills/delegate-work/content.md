# Delegate Work

The session model (Opus 5.5 by default) is the orchestrator. It thinks, designs, schedules, reviews, commits, and talks to the user. Delegate a slice when it is well specified and big enough that delegating saves more than the prompt and the review cost. The routing table names the cheapest executor that clears the quality bar for each kind of work.

Use this skill for each ad-hoc sub-agent and for plan execution. Inside `desplega:implementing`, only the executor choice changes. Its autonomy modes, checkpoints, plan bookkeeping, and commit rule stay.

## Routing

| Work | Executor |
|---|---|
| Orchestration, specs, the final verdict | the session model, never delegated |
| Code from a frozen spec | Codex `gpt-6.2-sol`, effort `medium`; `xhigh` for hard slices |
| UI and UX implementation | Fable 5.2 |
| Second-opinion review (large, security-sensitive or cross-cutting diff) | Codex `gpt-6.2-astra`, effort `high` |
| Small or routine sub-agent work | Sonnet 5.5 |
| Search, locate, digests | Haiku 5.5 |
| Trivial mechanical edits | Codex `gpt-6-luna` |

**Defaults, not limits.** When a cheaper executor's output misses the bar, run the work again on a stronger one without asking. Judge the output, not the price.

## How to run each executor

- **Session model**: stay in the main session.
- **Fable 5.2**: `Agent` with `model: "fable"`, in the background. Fable also takes hard problems: long-horizon reasoning, novel architecture with many unknowns, high-stakes design calls, and work that Opus 5.5 got wrong twice. For those, tell the user to switch with `/model`, or spawn a focused Fable `Agent` and judge its answer in the main session.
- **Sonnet 5.5**: `Agent` with `model: "sonnet"`. Routine work includes the two Claude review axes when you fan them out, API-level QA and E2E agents, and plan-verification agents.
- **Opus 5.5**: `Agent` with `model: "opus"`. Use it for the two Claude review axes on a complex, security-sensitive, or cross-cutting diff. Use it also for browser E2E (drive local URLs with a browser-automation agent, unless the user says otherwise).
- **Haiku 5.5**: `Explore` or locator agents with `model: "haiku"`. Haiku also does plan-structure validation, log and test-output triage, and bounded mechanical edits that need session tools (MCP, browser, secrets), so Codex cannot take them. Give it an exact edit list, with no feature code and no design calls. Escalate to Sonnet on the first miss.
- **A script**: bulk mechanical call sequences (about 10 or more similar tool or API calls, or a fan-out over a list). Write a throwaway script. It is the cheapest executor: one summary enters the context, and the raw payloads do not.
- **Codex**: the harness delegation tool, else `codex-exec.sh` (see Harness delegation). Pick the variant by scope:
  - `gpt-6-luna` (`high`): trivial, mechanical work only (renames, dependency bumps, formatting, codemod sweeps). It is weak at agentic terminal work, so escalate to `gpt-6.2-sol` on the first miss. Work with judgment (test fills, CI fixes, bug fixes) starts at `gpt-6.2-sol` `medium`.
  - `gpt-6.2-sol` (`medium`): the default for a well-specified phase or step. One vertical slice, clear verification, few unknowns. Also test and coverage fills, CI fixes, and single-file bug fixes with a known repro.
  - `gpt-6.2-sol` (`xhigh`): hard slices. Multi-file backend phases, cross-package changes, subtle debugging, and specs with known unknowns.
  - `gpt-6.2-astra` (`high`): reviews (see Verify). It is also the next rung when `gpt-6.2-sol` `xhigh` fails.
  - Route only to the slugs above. The model list also has older slugs (`gpt-5.6-*`, `gpt-6-sol`, `gpt-6.1-*`, the first Astra).
  - Leave Codex `ultra` (its own multi-agent mode) unused. Parallelism is the orchestrator's job, through worktrees.

**Keep in Claude, whatever the table says**:

- Work where writing the spec is the work (ambiguity means design).
- Tiny edits (under about 20 lines), where delegation costs more.
- Work that needs session tools (MCP, browser, secrets).
- Destructive or irreversible operations, pushes, and GitHub mutations.
- The judgment of delegated output. Executors can add reviews, but the join and the final verdict stay in the main session.

Heuristic: if the prompt reads as a work order, delegate it. If writing it forces decisions, it is design: keep it.

## Harness delegation

When the harness has a delegation tool (for example T3 `delegate_task`):

- Use that tool for an executor on another provider (Codex) or in a separate checkout.
- Use the native `Agent` tool for a sub-agent on the same provider.

When the harness has no delegation tool, use `codex-exec.sh` (below) for Codex work.

## Workflow-tool orchestration

Use a workflow script instead of ad-hoc `Agent` calls only when the harness has the `Workflow` tool and the user opted in. The desplega skills ask during setup, and a "yes" is the explicit opt-in that the tool requires. The routing above still applies, through the `agent()` options:

- **Model tiers**: `model: "haiku" | "sonnet" | "opus" | "fable"` (each alias resolves to the latest model of its family). Omit `model` for work at orchestrator quality: it inherits the session model. Set `effort` the same way: `low` for mechanical stages, higher only for verify and judge stages.
- **Named agents** (locators, analyzers, pattern-finders): the `agentType` option.
- **Codex**: an `agent()` can drive `codex-exec.sh` in its own worktree.
- **The join stays in the main session**: the workflow returns data (findings, reports, file lists). Diff reading, dedupe, the final verdict, plan bookkeeping, and commits happen in the main session.
- **Pause points go between workflow invocations**: run one workflow per wave or stage, and judge and check in between them. Keep human checkpoints out of scripts.

## Codex CLI fallback: `codex-exec.sh`

**Prerequisite**: the `codex` CLI on PATH, authenticated, with access to the gpt-6 models (`~/.codex/models_cache.json` lists the live slugs). Without it, the Codex rows are not available. Route implementation work to Claude (Opus for hard slices, Sonnet for routine ones) and tell the user why.

```bash
printf '%s' "$PROMPT" | bash ~/.claude/skills/delegate-work/scripts/codex-exec.sh \
  -m gpt-6.2-sol -e medium -C <workdir> -o <report-file> -l <log-file>
```

- `-m` and `-e` take the model and effort from the variant list (defaults: `gpt-6.2-sol`, `medium`).
- `-C` is the working root: a git worktree for parallel work, the repo root for sequential work.
- `-o` gets Codex's final message: read this report back. `-l` is the log, for monitoring only.
- `-i <image>` attaches one image. Repeat it for more images. The script stops on a missing file or a comma in the path. Codex drops a missing image without an error, and it splits `-i` values on commas.
- The sandbox defaults to `workspace-write` (edits inside `-C`, reads anywhere). Set `CODEX_BYPASS=1` only when the task must write outside its worktree.
- Outside a git repo (a judge or a review over frames, contact sheets, or a `/tmp` dir), set `CODEX_SANDBOX=read-only`. A read-only run adds `--skip-git-repo-check`, so it runs in any dir. Write modes keep the git-repo check: they need a git worktree, or a dir trusted in `~/.codex/config.toml`.
- Run it in the background (`run_in_background: true`, `timeout: 600000`).
- Send the prompt through stdin or a temp file. An inline prompt argument can be dropped silently and hang on stdin. A log of about 39 bytes means it hung.
- For review-fix rounds and crash recovery, run `codex exec resume --last` from the same dir. It costs less than a fresh run and keeps the context. After a crash, tell Codex to check the partial state with `git status` and `git diff` first, and to neither redo nor trust it.
- After 2 failed rounds on the same task, stop delegating. Take over, or escalate one model rung.

**Prompt contract**: Codex starts with no session context. Each prompt gives:

- The goal, the exact repo and paths, and a scope fence ("only Phase N, do not touch X").
- The non-goals and the verification commands.
- The standards line from `desplega:engineering-standards`: "smallest diff that solves the problem, no speculative abstractions".
- The report shape: status (completed, blocked, or failed), files changed, verification output, and notes.

Give the plan path as an absolute path in the main repo, because worktrees do not contain the untracked `thoughts/`. Tell Codex to leave the plan file alone: the orchestrator owns all plan bookkeeping.

## Worktrees and parallelism

Clean up each worktree when its slice is merged or abandoned: `git worktree remove <path>` and `git branch -d codex/<slug>`. Before the session ends, `git worktree list` shows only the main tree and the worktrees the user made.

- Sequential (linear plan): use the repo root or one dedicated worktree, one phase at a time. The orchestrator verifies, checks the boxes, commits per the `desplega:implementing` commit rule, and keeps the checkpoints.
- Parallel (independent slices): one worktree per slice, made with `git worktree add -b codex/<slug> <path> <integration-branch>`. Start one Codex run per ready slice. Merge back one at a time with `--no-ff`. Remove the worktree and the branch after the merge.
- Run `bun install` (or the equivalent) in each fresh worktree before the launch. A sandbox without dependencies verifies nothing.
- Codex cannot `git commit` inside a linked worktree (the index lives under the main repo's `.git`, so it gets EPERM). Tell it not to commit. The orchestrator commits.
- Parallel Claude agents in one tree need strict file fences. Each one commits only its own paths and never runs `git add -A`.

## Verify

- Read the full diff and judge it like a contributor PR. Codex and sub-agent claims are advisory.
- Run the phase verification commands yourself when the report is ambiguous.
- After a change to a web service layer, probe the running dev server. Unit tests miss RSC import crashes.
- When Codex, or any executor other than Fable 5.2 or the session model, touched a UI, run the UI check of `desplega:engineering-standards`. Fix spacing, copy, and empty states yourself.
- Run `desplega:code-reviewing` on the review schedule the caller chose, and report its two axes (Standards and Spec) separately. Inside `desplega:implementing`, follow its Setup step 3: "After each phase" reviews every phase diff, "Only at the end" reviews the final branch once, "Off" runs no automatic review, and Autopilot reviews the final branch once plus each phase the plan marks high-risk. Outside `desplega:implementing`, review once on the final branch.
- When a review runs on a large, security-sensitive or cross-cutting diff, add a `gpt-6.2-astra` `high` second opinion when Codex is available. Send the review prompt through the harness delegation tool. Without that tool, use `codex-exec.sh` or `codex exec review`. Then join the reviews: dedupe the findings, drop false positives, and rank the rest. The join and the final verdict stay in the main session.

## Failure and mismatch handling

Same as `desplega:implementing`: on blocked, failed, or a mismatch between plan and reality, ask with `AskUserQuestion` (Adapt, Retry, Skip, Stop). In Autopilot, make the call and record it. On abort, run `git worktree list`, then `git worktree remove --force` on each straggler, and delete the `codex/*` branches.
