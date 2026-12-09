# Phase Running

Execute one phase of a plan inside a background sub-agent. Run to completion without user interaction: the caller owns every user question and checkpoint. When something is ambiguous or broken, return `blocked` with the details.

The caller passes the plan path, the phase number, and optional extra context.

## Steps

1. **Load context**: read the full plan, the phase, and every file in its "Changes Required" section.
2. **Pre-flight**: return `blocked` on any of these:
   - An earlier phase has unchecked automated verification items.
   - A target file has merge conflict markers.
   - A file or directory that this phase needs from an earlier phase is missing.
3. **Execute**: apply the changes in "Changes Required". Adapt to small drift, such as a moved path or changed lines. Return `blocked` on a significant mismatch.
4. **UI check**: when the phase changes a UI, run the UI check of `desplega:engineering-standards`.
5. **Verify** each Success Criteria subsection:
   - **Automated Verification**: run each command and record pass or fail. On a failure, fix and run it again once. Report what still fails.
   - **Automated QA**: run each scenario yourself (browser, screenshot, CLI walkthrough) and record pass or fail.
   - **Manual Verification**: leave these unchecked. The caller handles them with the user.
6. **Update the plan**: check off (`- [x]`) only the Automated Verification and Automated QA items that passed. Update `last_updated` and `last_updated_by` in the frontmatter.
7. **Report**: return the summary below. Add any reusable lesson, so the caller can capture it with `/desplega:learning capture <insight>`.

## Report format

```text
Status: completed | blocked | failed
Phase: <N> - <phase name>
Files changed: <list>
Automated Verification: <N/M passed>
- [x] <check>: passed
Automated QA: <N/M passed>
- [x] <scenario>: passed
Manual verification needed:
- [ ] <manual item>
UI screenshot: <path, when the phase changes a UI>
```

For `blocked` or `failed`, add:

```text
Reason: <what blocks the phase, or the error>
Partial progress: <what finished before the stop>
Suggested action: <how the caller can unblock>
```
