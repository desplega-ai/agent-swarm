# Review sweep

One sweep handles every review thread and every finding on the head commit of a PR. `babysit-pr` runs one sweep in each round that has findings.

Review threads and their resolved state exist only in the GitHub GraphQL API. `gh pr view --comments` and the REST API do not show them. Use `gh-pr-comments.ts` for all thread work.

## Commands

```bash
COMMENTS=~/.claude/skills/babysit-pr/scripts/gh-pr-comments.ts

bun $COMMENTS list                                # unresolved threads and findings on head
bun $COMMENTS list --all                          # also resolved threads and older findings
bun $COMMENTS json                                # threads as JSON
bun $COMMENTS findings                            # review bodies and PR comments on head, as JSON
bun $COMMENTS handle  --thread <id> --body "..."  # reply and resolve
bun $COMMENTS reply   --thread <id> --body "..."  # reply only
bun $COMMENTS resolve --thread <id>               # resolve only
bun $COMMENTS verify                              # exit 1 if a thread is unresolved
```

The script gets the repo and the PR from the current checkout. `--repo owner/name` and `--pr N` override them. Thread ids are GraphQL node ids. Pass them back unchanged.

For a body with more than one line, or with backticks or quotes, use a quoted heredoc:

```bash
bun $COMMENTS handle --thread PRRT_xxx --body "$(cat <<'EOF'
Fixed in <sha>: ...
EOF
)"
```

## Steps

1. **Read.** Run `list`. Include outdated threads (`outdated` flag). Their lines moved, but the point of the comment usually stays true.
2. **Verify each claim** before you change code (see Verify a claim). Bot reviewers are often correct, and sometimes wrong with confidence.
3. **Fix** each real problem. Put the fixes in a commit that is separate from the original work, so that the reviewer can see the change.
4. **Push** the fixes. A thread that you resolve before the fix is on GitHub looks dismissed.
5. **Reply** to each thread, also to the threads that you decline (see Write the reply).
6. **Resolve** each thread that has a reply with content. A resolved thread says that you addressed the concern.
7. **Check** with `verify`. It must exit 0. A bot can review again after the push and open new threads or findings. Run `list` again, and do one more sweep if it shows new items.

## Verify a claim

Find the evidence for each comment before you act on it:

- **"This breaks convention X."** Read the convention (`CLAUDE.md`, `AGENTS.md`, or the linked lines). Then check whether the code near it follows the convention. A rule that the file already breaks is a different problem from a rule that this PR breaks.
- **"This reference is stale" or "this will break."** Search for the reference. Make sure that the target is gone. Search for other instances that the reviewer did not see.
- **"This is a bug."** Write the input that fails. If you cannot, say so in the reply, and change no code.

If a fix must not change behavior (for example, a refactor that the reviewer asked for), prove it. Compare the output before and after, or run the test that covers it. Write the proof in the reply.

### If the fix is a new enforcement rule

A finding about one instance often means that the whole class needs a lint or CI check. The check is also code, and it can be wrong. A wrong check is worse than no check, because it makes the next person delete working code to get a green CI.

- Before you enforce a rule, search for each consumer of the file or convention that the rule makes invalid. A file that looks unused in one delivery path can be necessary in a different path.
- Prove that the check fails. Add each failure that the check must find, and make sure that the check exits non-zero.
- Make sure that the check runs. A check in a job that runs only on a change flag must have a flag that matches the files that the check guards. Follow the flag to the path.

## Write the reply

Start with the content. Use one line of acknowledgement at most, and no thanks. Give the result, the commit sha, and the reason, so that the next reader does not need to find the reason again.

- **Fixed:** give the sha, the change, and how you verified it.
- **Fixed in a different way:** give what you did and why. Reviewers often find a real problem and suggest a worse fix.
- **Declined:** give the technical reason. Offer a follow-up if one is necessary. A decline with a reason resolves the thread. A decline with no reason dismisses it.
- **Partly fixed:** say which part you did not fix, and why.

**Findings outside threads** (review bodies, bot summary comments) have no thread to resolve. Answer them in one PR comment (`gh pr comment`). Name each finding and its result. Use the same rules as for a reply.
