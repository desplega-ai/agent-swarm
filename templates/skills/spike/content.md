# Spike

A spike answers one question with the least work. Spike code is not production code. The output is a report file and a decision.

## Step 1: Frame

Get these 4 items from the request:

- **Question**: the one question that the spike answers.
- **Stop rule**: the result that ends the spike.
- **Cap**: the limit on time and money. Default: 1 hour, no paid infra.
- **Kind**: `code`, `ui-variants`, or `infra`.

Ask only for the missing items, in one `AskUserQuestion` call (see `desplega:ask-user`). If the user says not to ask, infer the missing items, use the defaults, and write them in the report.

## Step 2: Isolate

An option is one candidate answer. Make one worktree for each option that needs its own code. One benchmark script that compares all options needs one worktree.

Run the commands from the root of the main tree (`git rev-parse --show-toplevel`). Start each worktree from the latest main:

```bash
git fetch origin
git worktree add -b spike/<slug> ../<repo>-spike-<slug> origin/main
```

If `origin/main` does not exist (for example, the repo has no `origin` remote), use the branch that is checked out in the main tree as the base. If the branch or the path exists already, add a number to the slug (`<slug>-2`). Never reuse or force an existing branch or path.

If the harness has a worktree tool or a delegation tool, use it. Run each option in a background sub-agent, in parallel. Pick the executor for each option with `desplega:delegate-work`.

## Step 3: Run

Do the least work that answers the question. Skip tests and polish.

- `ui-variants`: make N static HTML files. Each file must open from disk with no server and no build.
- `infra`: record each resource when you create it: name, provider, region, cost.

Stop when the result meets the stop rule. If the spike reaches the cap, stop and tell the user at once.

## Step 4: Report

Write the report file for every spike: also a short one, also one that ends in Drop, and also when no `thoughts/` folder exists yet. A chat summary does not replace the file.

Write it in the main tree, not in a spike worktree: `thoughts/<username|shared>/spikes/YYYY-MM-DD-<slug>.md`. Use the name of the user when you know it. Else use `shared`.

```markdown
---
date: YYYY-MM-DD
topic: "<question>"
verdict: go | no-go | unclear
---

# Spike: <question>

## Verdict
<go | no-go | unclear>: <one line>

## Evidence
Numbers, commands, and output that support the verdict.

## Surprises

## Keep
Files and snippets to use again, with paths.

## Resources
Each worktree, branch, dev server, and infra resource that the spike created, and its state.

## Cost
Time and money that the spike used, against the cap.
```

Then give a short summary in chat, with the paths to open.

## Step 5: End

Ask one `AskUserQuestion`. If the request already gives the choice, do not ask. If the user said not to ask, use Drop.

Never merge spike code into a feature branch. Before any push, check the diff for secrets, customer names, production data, and bulk mockup files.

| Question | Options |
|----------|---------|
| "Spike done. What next?" | 1. Promote to a plan or a one-shot, 2. Promote to a draft PR from the spike branch, 3. Iterate (one more round in the same worktree), 4. Drop |

- **Option 1:** give the `/desplega:create-plan` or `/desplega:one-shot` command with the report path. Use `/desplega:one-shot` only for 3 phases or fewer in one subsystem. To use spike code, implement it again or copy the named files.
- **Option 2:** push only the files that the PR needs.

Then remove the spike resources:

1. In all cases, stop the dev servers and delete the infra.
2. For options 1 and 4, copy each file in the Keep section into `thoughts/<username|shared>/spikes/assets/<slug>/` and change its path in the report. Then remove each spike worktree and its branch (`git worktree remove`, `git branch -D`). Use `--force` only after the copy.
3. Update the Resources section of the report with the final state of each resource. Keep the report file.

The spike is done when the report file exists and its Resources section lists every worktree that the spike made, with its final state.
