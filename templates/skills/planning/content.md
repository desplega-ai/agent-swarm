# Planning

Create a detailed implementation plan through iterative research and explicit decisions.

## Setup

1. **Autonomy**: questions, autonomy modes, and file-review follow `desplega:ask-user`. In Autopilot, research on your own, write the full plan, and present it for the final review only. In Critical, ask clarifying questions after each research step and show design options at decision points.
2. **Frontmatter**: do not ask about commits. Keep `commit: per-phase` (with `--no-commit`, write `commit: manual`). Write the autonomy mode in `autonomy:`.
3. **Orchestration**: unless Autopilot, ask once. Skip the question when the `Workflow` tool is not available in the session:

   | Question | Options |
   |----------|---------|
   | "Run the research fan-out as Workflow scripts? (more parallel agents, higher token use)" | 1. Yes, Workflow fan-out, 2. No, plain sub-agents (Default) |

   A "yes" is the explicit opt-in that the Workflow tool requires. In Autopilot, use plain sub-agents.
4. **Prior learnings**: if `~/.agentic-learnings.json` exists, run `/desplega:learning recall <topic>`.

## The 10 Rules

1. **Scaffold first**: before any research, exit plan mode. Create `thoughts/<username|shared>/plans/YYYY-MM-DD-description.md` from `template.md` in this skill's directory. Use the user's name when you know it (for example `taras`), else `shared`. The file grows step by step, so the user can correct the course early.

2. **Sub-agent everything heavy**: file reads, research, and validation run in background sub-agents (`run_in_background: true`). Keep raw tool output out of the main session.
   *Sub-agent menu*: `codebase-locator` (find files), `codebase-analyzer` (current implementation), `codebase-pattern-finder` (similar features). Use the `context7` MCP for library details, and `Explore` or `general-purpose` to read the named files.
   *Executor routing*: pick each sub-agent's model with `desplega:delegate-work`. With the Workflow opt-in, run the research fan-out of each section as a Workflow script. Write the plan itself in the main session.

3. **Ask through `desplega:ask-user`.**

4. **Ask after each step (Critical and Verbose), then loop**: work section by section, in this order: Current State Analysis, Implementation Approach, Phase Outline, Phase Details. For each section, spawn sub-agents, synthesize the findings with `file:line` refs, ask about the gaps, draft, then go to the next section. Assumed inputs are the top source of bad plans. When a decision depends on a fact that only a run can give, offer a spike (`/desplega:spike`) before you draft that phase.

5. **Concrete deliverable per phase**: each phase Overview names the file, feature, or output that exists when the phase is done. "Improve X" and "refactor Y" are smells.

6. **Proof of work**: put as much as possible into Automated Verification (runnable commands) and Automated QA (agent-driven browser checks, screenshot diffs, CLI walkthroughs). Manual Verification is the exception.

7. **Propose splitting**: split a phase with more than 4 sub-steps or more than 2 distinct concerns. When the plan does not fit one implementation session, split it into smaller plans (for example contract, then storage, then UI). When the whole task fits in about 1 to 3 phases in one subsystem, suggest `/desplega:one-shot` instead.

8. **Push back with radical candor**: use `desplega:feedback` when the plan is too big or vague, mixes concerns, or has clear risks. Test each proposed abstraction, layer, and new dependency against `desplega:engineering-standards` (deletion test, two-adapters rule, new-dependency test). Challenge each failure per its Pushback protocol, with the simpler alternative sketched.

9. **Validate the structure with a Haiku sub-agent** before you show the plan (`general-purpose` with `model: haiku`). It compares the plan with `template.md` in this skill's directory. It checks that each phase has the three Success Criteria subsections and that all items use `- [ ]`. It checks that automated checks are runnable commands and that referenced paths exist. Apply the fixes before you show the plan.

10. **Hand off to a fresh session, never implement here.** Close-out sequence:
    1. Open or offer file-review per `desplega:ask-user`. In Critical, the menu in sub-step 4 has the "Review in file-review" option.
    2. Optionally offer `desplega:reviewing` for a gap analysis.
    3. If the session gave a reusable lesson, you can capture it with `/desplega:learning capture <insight>`.
    4. Ask:

       | Question | Options |
       |----------|---------|
       | "Plan ready. What is next?" | 1. Implement in a fresh session, 2. Run `/review` first, 3. Done for now (park the plan), 4. Review in file-review (Critical only) |

    5. On "Implement in a fresh session", use the `desplega:handoff` skill to write the prompt for the new session. A fresh session keeps the implementation context clean.
