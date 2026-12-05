# Implementing

Orchestrate an approved plan phase by phase. A background `desplega:phase-running` sub-agent executes each phase. Keep reads, research, and validation in background sub-agents (`run_in_background: true`), so raw tool output stays out of the main session.

## Autonomy

Questions, autonomy modes, and file-review follow `desplega:ask-user`. This skill adds:

- **Autopilot**: run all phases. Pause only for manual verification or a blocker. After each phase, post one line: `Phase N/M done: <result>. Next: <name>.`
- **Critical**: pause between phases for approval. Put the changed paths in the phase report. The phase pause is the next-step menu for "Review in file-review".
- **Verbose**: open file-review after a phase with significant changes.

## Setup

If the caller gives no plan path, ask for one. Read the plan in full. Set the frontmatter to `status: in-progress`, so the progress hooks know the active plan. If `~/.agentic-learnings.json` exists, run `/desplega:learning recall <topic>`.

1. **Branch**: run `git branch --show-current`. Then ask:

   | Question | Options |
   |----------|---------|
   | "You are on branch `<current-branch>`. Where should the implementation go?" | 1. Continue on the current branch, 2. Create a new branch |

2. **Commits**: do not ask. Read `commit:` from the plan frontmatter.
   - `per-phase`, or no `commit:` field: commit each phase when it closes (phase loop, step 7). Use the message `[Phase N] <phase name>`.
   - `manual`: do not commit. The user commits.

3. **Code review**: in Autopilot, use the per-phase review and do not ask. Otherwise ask:

   | Question | Options |
   |----------|---------|
   | "Run an automatic code review after each phase?" | 1. Automatic two-axis review per phase (Recommended), 2. Only at the end (one review before completion), 3. Off (I review myself) |

## Phase loop

Start at the first unchecked item. Trust the checked items, unless a check shows otherwise.

1. Read the phase overview in the main session.
2. Pick the phase executor and the harness tool with `desplega:delegate-work`. The default is a `desplega:phase-running` agent through the `Agent` tool (`run_in_background: true`). Pass the plan path and the phase number. Only the executor changes. The rest of this loop stays the same.
3. When the agent finishes, read its report: status (completed, blocked, or failed), changed files, and verification results.
4. If the phase changes a UI, make sure the report has the result of the UI check from `desplega:engineering-standards`. Run the check yourself when it is missing.
5. With per-phase review, run `desplega:code-reviewing` on the phase diff. The spec source is the phase body and its Success Criteria. A Critical finding blocks the phase: fix it and verify again before the commit. With "Only at the end", skip this step and run one review over the full diff before completion.
6. Unless Autopilot, pause with `AskUserQuestion`. Show the automated results, the changed paths, and the manual verification items from the plan. When the user asked for several phases in a row, pause only after the last one.
7. Check off a manual verification item only after the user confirms it. Commit per the Setup rule only when the automated checks pass and the user confirms the manual items. In Autopilot, the automated checks are enough. Go to the next phase.

## Mismatches

When the plan and the code do not agree, find out why before you continue. Unless Autopilot, ask:

| Question | Options |
|----------|---------|
| "Issue in Phase [N]: expected [what the plan says], found [actual situation]. Why it matters: [explanation]. How should I continue?" | 1. Adapt the plan to match reality, 2. Continue as planned, 3. Stop and discuss |

In Autopilot, make the call and record it in the plan.

## Completing implementation

When all phases are complete and verified:

1. Update the automated verification checkboxes. Leave a manual verification item unchecked until the user confirms it.
2. Set the plan frontmatter to `status: completed`.
3. Run the feature once end to end (CLI walkthrough, API call, or browser). Put the command output or the screenshot path in the final report.
4. If the work gave a reusable lesson, you can capture it with `/desplega:learning capture <insight>`.
5. If the work ships as a GitHub PR, use `desplega:babysit-pr`. It opens the PR if there is none. Use `--once` for one review sweep, and `/desplega:land` to merge.
