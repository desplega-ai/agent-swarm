# One-Shot

Plan and implement a small task in one session. Keep the discipline of the full pipeline (a written plan, verification, code review) with less ceremony.

## Scope check

One-shot is for small work: about 3 phases or fewer, in one subsystem. Check this at each stage. When the work grows past that, write one line of warning ("this grew past 3 phases or one subsystem") and continue.

Stop and hand off to `/desplega:create-plan` only when the user asks for a plan. Pass the yolo plan as input context.

## Step 1: Assess

- **No task given**: ask what to build, in one `AskUserQuestion` call.
- **Clear** (the goal is unambiguous, the approach is obvious, no real trade-offs): start. Ask no questions.
- **Not clear**: look up the facts yourself with quick background sub-agents (routed per `desplega:delegate-work`). Bring only the real decisions to the user, in one bundled `AskUserQuestion` call with 2 or 3 decisions. Each question has a recommended answer (`desplega:ask-user`). Ask one round only. If the answers show that the work is big, give the scope warning and continue.

## Step 2: Yolo plan

Before you implement, create `thoughts/<username|shared>/plans-yolo/YYYY-MM-DD-<slug>.md`. Use the user's name when you know it, else `shared`. The file is a running log: check off each todo when it is done, and add each decision when you make it. If the session dies, the file is the handoff.

```markdown
---
date: YYYY-MM-DDTHH:MM:SSZ
topic: "<Task>"
status: in-progress   # in-progress | done | escalated
---

# <Task>

## Goal
One paragraph: what exists when this is done.

## Decisions
- <decision>: <one-line reason> (asked | assumed)

## Todo
- [ ] <step>
- [ ] <step>

## Verification
- `<runnable command>` (typecheck, tests, lint: whatever proves it works)
```

## Step 3: Implement

Work through the todo list. Route spawned sub-agents per `desplega:delegate-work`. Hold the code to the `desplega:engineering-standards` bar. When the task changes a UI, run the UI check of `desplega:engineering-standards`.

## Step 4: Verify

Run each command in the Verification section. Fix and run again until all pass.

## Step 5: Quick code review

Run `desplega:code-reviewing` on the diff. The spec source is the yolo plan. Fix the Critical and Important findings. Note the Minor ones in the plan file.

## Step 6: Commit

Unless the user said they commit themselves, commit with a short message about the change. Set the yolo plan to `status: done`. Then report what shipped, the verification results, the review outcome, and the path to the yolo plan.
