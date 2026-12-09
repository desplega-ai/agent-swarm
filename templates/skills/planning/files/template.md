---
date: YYYY-MM-DD
author: [name]
topic: "[Feature/Task Name]"
status: draft
autonomy: critical
commit: per-phase
---

# [Feature/Task Name] Implementation Plan

## Overview

Brief description (1–3 sentences): what we're doing and why.

- **Motivation**: [driving constraint, incident, ticket, or stakeholder ask]
- **Related**: [`path/to/file.ext`, issue/PR link, `thoughts/<username>/research/[relevant].md`]

## Current State Analysis

[What exists now, what's missing, key constraints. Include `file:line` references for anything load-bearing.]

## Desired End State

[Specification of the desired end state and how to verify it.]

## What We're NOT Doing

[Explicitly out-of-scope items.]

## Implementation Approach

- [Strategy bullet 1: one line]
- [Strategy bullet 2: one line]
- [Sequencing decision or trade-off made]

## Quick Verification Reference

Common commands to verify the implementation locally:
- [Primary test command, e.g. `make test` / `npm test`]
- [Linting command, e.g. `make lint` / `npm run lint`]
- [Build command if applicable]

---

## Phase 1: [Descriptive Name]

### Overview

[1–2 sentences: the concrete deliverable produced by this phase.]

### Changes Required:

#### 1. [Component/File Group]
**File**: `path/to/file.ext`
**Changes**: [Summary of changes]

### Success Criteria:

#### Automated Verification:
*(Runnable commands: tests, lint, type-check, build.)*
- [ ] Tests pass: `make test`
- [ ] Linting passes: `make lint`
- [ ] [Other automated check]: `command here`

#### Automated QA:
*(Agent-driven proof of work, the same job a human QA does: browser walkthrough, screenshot diff, CLI walkthrough.)*
- [ ] [Scenario the agent verifies end to end]

#### Manual Verification:
*(Only what needs a human: visual judgment, real-device performance, places the agent cannot reach.)*
- [ ] [Human-only step]

**Implementation Note**: After this phase, pause for manual confirmation.

*(Repeat the Phase block for Phase 2 to Phase N.)*

---

## Appendix

- **Follow-up plans**: [links to follow-on plans, if this is part of a larger effort]
- **Derail notes**: [things noticed during planning but out of scope, captured so they are not lost]
- **References**:
  - Research: `thoughts/<username|shared>/research/[relevant].md`
  - [Other links: issues, PRs, ADRs, external docs]
