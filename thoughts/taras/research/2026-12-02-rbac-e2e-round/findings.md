---
date: 2026-12-02
topic: RBAC E2E round, merged findings
status: input for /desplega:create-plan
sources: audit-api-access.md, audit-api-roles.md, audit-ui.md (read-only code audits), probe-api.md, probe-ui.md (live probes on a throwaway stack, main@1cf83a74a9)
---

# RBAC E2E round: merged findings

Five agents ran on 2026-12-02: three read-only audits (Codex gpt-6.2-astra x2, Opus 5.5) and two live probes (Opus 5.5) on a local API and dashboard. Each source report is next to this file. Claude checked F1, F2 and F4 against the code and live.

## A. Fixed in the hotfix PR (branch fix/rbac-setup-script-admin-only)

| ID | Finding | Evidence |
|---|---|---|
| F1 | "Agents & runtime: Manage" writes any agent's `setupScript` (bash at worker boot, swarm credentials) | probe-api ROLE-1, confirmed live and by scenario |
| F2 | `execConfigRefusal` passed every person, so `repo.merge-policy.write` (Configuration Manage) changed repo url, clonePath and hooks | found while fixing F1, scenario fails without the fix |
| F3 | Configuration Manage held `extension.write` + `extension.activate` (in-process code when inline install is on) | probe-api ROLE-2 |

Production check (read-only, 2026-12-02): no role holds `agent.profile.update.any`. 2 custom roles, 7 roles in total.

## B. Confirmed bugs to fix in the round

| ID | Sev | Finding | Source |
|---|---|---|---|
| F4 | high | Suspending every admin leaves 0 active admins (PATCH status=suspended, 200 each). Deletion is suspected too. Role PUT and merge already refuse (409 `last_admin`) | audit-api-roles ROLE-16, confirmed live by Claude |
| F5 | med | After a demotion, a 403 does not refetch whoami: the tab keeps the old pages and controls until reload, or until focus once the data is over 60 s old | probe-ui UI-2 |
| F6 | low | "New improvement" shows without `improvement.submit`; send fails with a raw admission toast | probe-ui UI-1 |
| F7 | low | `/tasks/<id>` for another person's task: 4 s skeleton, then "Task not found" (API 403). `/sessions/<id>` shows the right message | probe-ui UI-3 |
| F8 | low | A role with zero pages is told "Your role can read sessions but not start them" | probe-ui UI-4 |
| F9 | low | A listed approver without `approval.respond` is told "An admin or an approver can" answer | probe-ui UI-5 |
| F10 | low | Files-off notice links a viewer to Configuration, which bounces to Home | probe-ui UI-6 |
| F11 | nit | New-role form keeps a stale "Role name already exists" error | probe-ui UI-7 |
| F12 | low | `POST /api/invites` ignores unknown keys (`roles: [...]` gave `requester`, no warning) | probe-api ADM-1 |

## C. Suspected bugs (verify, then fix)

| ID | Finding | Source |
|---|---|---|
| F13 | A demoted manager can finish an already admitted role write: the actor's grant is not re-read in the write transaction | audit-api-roles ROLE-11 |
| F14 | A vote on a user-only or unrestricted approval may land after the voter lost `approval.respond` (the in-transaction recheck runs only for role lists) | audit-api-roles APR-02 |
| F15 | An open app realtime socket keeps getting events after the person loses app access (no app-role listener) | audit-api-roles APP-05 |
| F16 | `OnboardingRedirect` and `FirstTaskInvitePrompt` use `useCan`/`useIsAdmin`, not `useCanPrompt` (stale admin grants, older API) | audit-ui UI-38, UI-40 |
| F17 | Access card shows "Checking your account..." forever when whoami keeps failing | audit-ui |
| F18 | Persisted whoami key uses the last 4 token characters: two tokens can share an entry and flash the other person | audit-ui |
| F19 | A configured default role that no longer exists makes `effective` fall back to `admin` (fail-open) | audit-api-roles DEF-02 |
| F20 | Postgres seed sync does not restore a dropped default-role trigger | audit-api-roles |
| F21 | `/tasks/:id/lineage` needs the tasks page: a Sessions-only person is bounced | audit-ui |
| F22 | REST and user MCP use different account-eligibility checks during a merge | audit-api-access |

## D. Decisions for Taras

| ID | Question | Source |
|---|---|---|
| D1 | "Approvals: Manage" (`approval.cancel.any`) can cancel approvals it cannot answer. Keep? | probe-api APR-1 |
| D2 | An admin can mint a token for another person and read their sessions. Ties to #3881 | probe-api SES-1 |
| D3 | Open reads for a role with no verbs: people directory (emails, roles, token previews, audit events), owner-less tasks, `user:<id>` and `agent:<id>` KV, task realtime channels; realtime connects with a bearer header and no ticket | probe-api ADM-2, APP-1, APP-2; probe-ui S-1 |
| D4 | No built-in non-admin role holds `approval.respond`, so a listed requester or viewer can never answer. Warn at create? | probe-ui S-3 |
| D5 | `prompt-template.write` stays in Configuration Manage (steers agents, no code) | probe-api ROLE-2 |
| D6 | Role description edits have no `expected` check (last write wins) | audit-ui |
| D7 | A deleted role's name can be reused, and an open approval then matches the new role | audit-api-roles APR-04 |

## E. Test gaps (no bug presumed)

API (black-box scenarios, both engines):
- T1 Route x role sweep: every operation as each built-in role and custom roles, allow or deny against the role's verbs. The probe's `sweep.ts` ran 2898 calls with 0 mismatches. A scenario needs the route postures without a repo import (an `x-rbac` field in OpenAPI, or a checked-in posture list).
- T2 Races: two admins demote each other; two PATCH or PUT writes from one `expected`.
- T3 Credential lifecycle on open transports: suspend, merge, revoke and auditor grant, with REST and an open MCP session.
- T4 A user script run whose person loses a verb mid-run.
- T5 Config list, by-id and resolved responses before and after losing `config.read.secrets`.
- T6 App KV writes by a viewer on stored rows; realtime after app access is removed.
- T7 The default role for each user-creation path (Slack, Chat SDK, OAuth, AgentMail, invites, POST /api/users).
- T8 A viewer with Title `admin` across REST and MCP.

Dashboard (Playwright specs):
- T9 A role change in an open tab (focus refetch, 403 refresh).
- T10 Admin pages (People, Roles, Secrets) walked with an admin user token.
- T11 Home tiles never link to hidden pages.
- T12 An older API without `sections` or `grants` on a user tab.
- T13 Command palette recents and search providers after a demotion.
- T14 Connection switch: user A, operator key, user B.
- T15 Roles gate latch keeps unsaved edits across an API restart.
- T16 Suspended person or revoked token, end to end.
- T17 Phone layout for a Sessions-only person.
