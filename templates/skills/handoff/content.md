# Handoff

Write the prompts and stop. The topics continue in the new sessions, not in this skill. Treat the argument text as extra notes from the user. A leading `split` selects split mode and is not a note.

## Step 1: Find the topics

A topic is one goal. List the topics of this session, one line for each topic. Give one prompt for each topic. If the user says "split", list all topics, also the topics that are done or parked.

## Step 2: Get the state

Get each fact from a command, not from memory:

- Repo and worktree: `git rev-parse --show-toplevel`
- Branch: `git branch --show-current`
- PR: `gh pr view --json url,state`
- Plan: the plan path, and the first phase that has unchecked boxes.

If a command does not give a fact, write `unknown`.

## Step 3: Write the prompts

Write each prompt in its own fenced `text` block. Use 25 lines or fewer. Use this order:

```text
Goal: <one sentence>
State: repo <abs path>, branch <name>, worktree <abs path>, PR <url>, plan <abs path>, next phase <N>
Decisions: <each decision, with its reason>
Ruled out: <each option that was rejected, with its reason>
Next step: <one concrete action>
Verify: <command that shows that the next step worked>
Constraints: <rules from the user for this work>
```

- If a desplega plan exists, start the prompt with `/desplega:implement-plan <plan path>`. Then add only the facts that the plan does not hold.
- If the state does not fit in 25 lines, write it to `thoughts/<username|shared>/handoffs/YYYY-MM-DD-<slug>.md` with `date` and `topic` frontmatter. This is the only place for handoff files. The prompt then starts with "Read <abs path> first."
- Make each prompt stand alone: absolute paths, and no references to this chat ("as discussed", "option 2").

## Step 4: Offer to start

If the harness has a tool that starts a new thread or session, ask the user with `AskUserQuestion` whether to start one for each prompt. Start a session only after a yes.
