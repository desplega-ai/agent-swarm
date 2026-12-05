# Reviewing

Critique a research, plan, or brainstorm document to find gaps, weaknesses, and quality issues. For a code diff, use `desplega:code-reviewing`.

## Setup

Questions, autonomy modes, and file-review follow `desplega:ask-user`. The menu in Step 7 is the next-step menu. This skill adds:

- **Autopilot**: run the full review, auto-fix Minor issues, and present a summary at the end.
- **Critical**: ask about Critical and Important findings. Auto-fix Minor ones.
- **Verbose**: walk through each finding and confirm before each change. Open file-review after the review.

Unless Autopilot, ask once at the start:

| Question | Options |
|----------|---------|
| "How should I present the review findings?" | 1. Append errata section to the document (Recommended), 2. Auto-apply fixes to the document, 3. Write a separate review file to `thoughts/*/reviews/` |

## Steps

### Step 1: Read and classify

Read the document in full. Get its type from the path (`/research/`, `/plans/`, `/brainstorms/`) or from its structure. Ask only when the type stays ambiguous.

### Step 2: Structural check

| Type | Required frontmatter | Required sections |
|------|----------------------|-------------------|
| Research | `date`, `researcher`, `topic`, `status` | Research Question, Summary, Detailed Findings with `file:line` refs, Code References, Open Questions |
| Plan | `date`, `author` (older plans: `planner`), `topic`, `status` | Overview (Motivation and Related), Current State Analysis, Desired End State, What We're NOT Doing, Implementation Approach (one-line bullets), Quick Verification Reference, Phases with Changes Required and all three Success Criteria subsections (Automated Verification, Automated QA, Manual Verification), Appendix |
| Brainstorm | `date`, `author`, `topic`, `status` | Context, Exploration (Q&A pairs), Synthesis, Next Steps |

### Step 3: Content analysis

- **Research**: does a `file:line` ref back each finding? Is any claim without codebase evidence? Did an obvious area go uninvestigated? Is each open question still open, or do the findings answer it?
- **Plan**: are phases missing, or is there a gap in the sequence? Can each success criterion be acted on? Does the plan assume unstated facts about the codebase? Does it cover error handling or rollback? Is there a risk of scope creep? Test each proposed abstraction, layer, and new dependency against `desplega:engineering-standards` (deletion test, two-adapters rule, new-dependency test). Flag each failure as Important.
- **Brainstorm**: did an important angle stay unexplored? Did a conclusion come before enough exploration? Are the constraints and requirements clear? Is the document ready for research or planning?

### Step 4: Gap identification

Find what is missing or assumed. Check claims against the codebase when needed (spawn a `codebase-analyzer` agent). Find unstated assumptions and internal contradictions. Check that external references are still valid.

### Step 5: Present findings

Sort each finding into one severity:

| Severity | Meaning | Action |
|----------|---------|--------|
| **Critical** | Blocks correctness or completeness | Discuss with the user |
| **Important** | A significant gap or weakness | Discuss with the user (auto-fix in Autopilot) |
| **Minor** | Formatting, typos, small inconsistencies | Auto-fix, except in Verbose |

Present a text summary with the findings grouped by severity.

### Step 6: Apply or discuss

The reviewer finds issues, and the author fixes them. Edit the document only for Minor auto-fixes and for the fixes that Auto-apply mode allows.

- **Append errata**: auto-fix the Minor issues. Append this section at the end of the document:

  ```markdown
  ## Review Errata

  _Reviewed: YYYY-MM-DD by [reviewer]_

  ### Critical
  - [ ] [Finding and recommended action]

  ### Important
  - [ ] [Finding and recommended action]

  ### Resolved
  - [x] [Minor issue]: auto-fixed
  ```
- **Auto-apply**: auto-fix the Minor and Important issues. For Critical findings, ask:

  | Question | Options |
  |----------|---------|
  | "There are [N] Critical findings. Should I auto-apply fixes for those too?" | 1. Yes, apply the Critical fixes too, 2. No, leave the Critical items as errata for me |

  Apply the Critical fixes only when the user says yes. Append the same `## Review Errata` section, with two subsections: `### Applied` (`- [x] [Finding]: auto-applied`) and `### Remaining` (`- [ ]` for each Critical item not applied).
- **Separate file**: write the review to `thoughts/*/reviews/YYYY-MM-DD-review-of-<original-slug>.md`. Include all findings, with references back to the original document.

### Step 7: Workflow handoff

If the review gave a reusable lesson, you can capture it with `/desplega:learning capture <insight>`. Then ask "Review complete. What is next for this [document type]?" with the options for the document type. In Critical, add "Review in file-review".

| Document type | Options |
|---------------|---------|
| Brainstorm | 1. Start research (`/research`), 2. Create a plan directly (`/create-plan`), 3. Done for now |
| Research | 1. Create a plan (`/create-plan`), 2. Done for now |
| Plan | 1. Start implementation (`/implement-plan`), 2. Done for now |
| Unclear | 1. Suggest the next step, 2. Done for now |
