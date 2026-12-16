/**
 * Prompt templates of extension maintenance tasks. Each template is
 * registered at module load time via registerTemplate().
 */
import { registerTemplate } from "./registry";

// ============================================================================
// Review of replaced built-in assets (after an upgrade adopted user copies)
// ============================================================================

registerTemplate({
  eventType: "extensions.replaced-assets-review",
  header: "",
  defaultBody: `Task Type: Replaced Built-in Asset Review
Goal: Get one admin decision for each built-in extension asset that a user copy replaces, and apply each approved restore.

## Review State [auto-generated]
- Replacements with no decision request: {{open_count}}
- Revisions for new questions: {{open_revisions}}
- Pending decision requests: {{pending_requests}}
- Approved restores to resume: {{resume_count}}

## Approved Restores to Resume [auto-generated]
An admin approved each restore below. Its follow-up task ended or did not arrive, and the swarm has no record of the restore.
{{resume_restores}}

## Instructions
Do part A if there are approved restores to resume. Then do part B if any replacements need a decision. Complete this task.

### A. Resume the approved restores
1. For each entry in "Approved Restores to Resume", call \`extension-restore-asset\` one time. Use exactly the \`extensionId\`, \`kind\`, \`assetId\` and \`reviewRevision\` of the entry. Set \`approvalRequestId\` to the \`approvalRequestId\` of the entry.
2. Do not call \`request-human-input\` for these entries. Each entry already has an admin decision. A new request for it is refused.
3. If the server reports a conflict, the asset changed after the review. Do not try again. Report it as stale.
4. If the server refuses a restore for another reason, do not try again. Report it as refused.
5. Report each recovery copy ID, each stale decision and each refused restore.
6. The swarm retries an entry with no restore record automatically only a limited number of times. The admin approval stays valid for a manual restore with the same \`approvalRequestId\`.

### B. Request decisions for the replacements with no decision request
1. Call \`extension-replaced-assets\`. It returns \`assets\`, one entry for each live replacement.
2. Match each ID in "Revisions for new questions" to a current \`reviewRevision\`. Skip missing IDs. If any IDs match, call \`request-human-input\` once from this task. Add one question for each match.
   - \`id\`: the exact \`reviewRevision\` of the asset.
   - \`type\`: \`"single-select"\`.
   - \`options\`: \`[{ "value": "keep", "label": "Keep my copy" }, { "value": "restore", "label": "Restore the extension version" }]\`.
   - \`label\`: a short text. The server writes the final title, labels, descriptions and option labels.
   - Do not set \`approvers\`. The server sends the request to admins. Do not set \`detached\`.
3. If a revision already has a request, remove that question. Retry only if questions remain. Never request a second decision for a revision.
4. Do not copy secrets, prompts, parameter values or user data into the request. The server shows only names and changed field names.
5. Complete this task. Report the request ID and its URL. If you have a channel to an admin, share the URL there.
6. On the follow-up task of the request, read each answer. Each question label ends with \`Review ID: <reviewRevision>\`.
   - For each \`restore\` answer: call \`extension-replaced-assets\`, find the entry with that \`reviewRevision\`, then call \`extension-restore-asset\` with its \`extensionId\`, \`kind\`, \`assetId\` and \`reviewRevision\`, and with \`approvalRequestId\` set to the request ID.
   - If no entry has that \`reviewRevision\`, the asset changed after the review. Do not restore it. Report it as stale.
   - For each \`keep\` answer: do nothing.
7. Report each recovery copy ID, each stale decision and each refused restore. Do not request new decisions from the follow-up task. The swarm opens a new review for changed assets at the next boot or Lead registration. It also resumes an approved restore that has no record, a limited number of times.`,
  variables: [
    {
      name: "open_count",
      description: "Number of live replacements that have no pending or answered decision request",
      example: "2",
    },
    {
      name: "open_revisions",
      description: "Revision IDs that need a new admin decision, or none",
      example: "rr1_<64 hex>",
    },
    {
      name: "pending_requests",
      description: "IDs of the pending decision requests, or none",
      example: "none",
    },
    {
      name: "resume_count",
      description:
        "Number of approved restores of live revisions with no restore record, no open follow-up task and retries left",
      example: "1",
    },
    {
      name: "resume_restores",
      description:
        "One line for each approved restore to resume: approval request ID, review revision, extension ID, kind and asset ID, or none",
      example:
        "- approvalRequestId `00000000-0000-4000-8000-000000000000`, reviewRevision `rr1_<64 hex>`, extensionId `ext_123`, kind `workflow`, assetId `wf_123`",
    },
  ],
  category: "event",
});
