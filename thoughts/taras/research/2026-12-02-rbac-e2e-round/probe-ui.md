# RBAC dashboard probe (UI)

Stack: API http://localhost:3413 (2.16.4), dashboard http://localhost:5413. Browser: agent-browser session `rbac-ui-probe`, 1440x900 and 390x844.

Probe data (all prefixed `ui-probe-`): people admin, admin2, requester, viewer, auditor (viewer + auditor), sessions (custom role `ui-probe-sessions-only`: sessions-tasks manage, sections [sessions]), zero (custom role `ui-probe-zero`: no areas, sections []). Tokens and ids: `/tmp/rbac-e2e-probe/ui-probe/people.json`. Records: tasks `cb07daa4` (requester), `66abb57f` (sessions), `06860188` (operator, no owner), workflow `ui-probe-wf` (`e7e753cf`), schedule `ui-probe-sched` (`0247180b`, disabled), approval `d0a2b27e` (approvers: viewer, requester), invite for `ui-probe-invitee@example.test` (role ui-probe-sessions-only). Role `ui-probe-custom1` was created and deleted through the UI.

Note: an admin tab always opens the "Name your organization" modal. It has no close control and blocks every click. To keep global config unchanged, I hid it in the DOM (`ui-probe/hide-org.sh`) before each admin step. A real admin on a fresh install must save an org name before using any page. That is by design (`organization-name-dialog.tsx`), but it is listed under Suspicious.

## Confirmed bugs

### UI-1. "New improvement" shows for roles without `improvement.submit`, and the server answers with a raw admission string
- Severity: low-medium
- Steps: log in as `ui-probe-zero` (or requester, viewer: none of the built-in non-admin roles hold `improvement.submit`). Click the Improvements (bulb) header button, click "New improvement", type text, click Send.
- Expected: the button is hidden or disabled for a role without `improvement.submit` (the same as `improvement.approve` is gated with `useCan`).
- Actual: the form opens and Send fails with the toast `Forbidden: admission: missing permission 'improvement.submit'`. Code: `components/improvements/improvements-sheet.tsx` and `improvement-header-button.tsx` gate only `improvement.approve`.
- Screenshot: `ui-shots/zero-improvement-send.png`

### UI-2. A 403 from admission does not refresh the stale grants: the demoted tab keeps showing pages and controls
- Severity: medium
- Steps: zero holds a role with Sessions & tasks manage. Open `/memory` (fresh load). Change the role to `ui-probe-zero` through `PUT /api/users/{id}/roles`. In the same tab, click Tasks in the sidebar, click "New task", type, click Create task.
- Expected: after the first refusal the tab refetches whoami and follows the new role (redirect, hide controls), or the message tells the person that their access changed.
- Actual: the sidebar, the Tasks page and the "New task" dialog stay. Create fails with `Forbidden: admission: missing permission 'task.create.own'` (two identical toasts). whoami refetches only on reload or window focus after its 60 s `staleTime` (`api/hooks/use-whoami.ts`, no `refetchInterval`, no 403 hook). A reload follows the new role correctly with no loop.
- Screenshot: `ui-shots/zero-stale-create-task.png`, `ui-shots/zero-demoted-stale-tasks.png`

### UI-3. Task detail of a session you cannot read says "Task not found."
- Severity: low
- Steps: as `ui-probe-sessions` (or auditor with All users off), open `/tasks/cb07daa4-db32-4a4a-bc34-0eea181f2a31` (the requester's task). The API answers 403 `You don't have access to this session. Ask the owner to share it.`
- Expected: the same "You don't have access / Ask the owner to share it" state that `/sessions/<id>` shows.
- Actual: about 4 s of skeleton, then "Task not found."
- Screenshot: `ui-shots/sessions-only-foreign-task-notfound.png` (sessions page for contrast: `ui-shots/sessions-only-foreign-session.png`)

### UI-4. Session notices tell a role with no session access that it "can read sessions"
- Severity: low
- Steps: as `ui-probe-zero` (no `task.read.own`), click "Session about this page" in the header.
- Expected: a notice that the role has no access to sessions.
- Actual: "Your role can read sessions but not start them. Ask an admin for the Requester role."
- Screenshot: `ui-shots/zero-page-session-panel.png`

### UI-5. Approval detail tells a listed approver that "an approver can" answer
- Severity: low (copy), see also Suspicious S-3
- Steps: create an approval with `approvers.users` = [viewer, requester]. Open `/approval-requests/d0a2b27e-...` as viewer or requester.
- Expected: a reason the person can act on, for example "You are listed, but your role lacks approval.respond. Ask an admin."
- Actual: "Your role cannot answer approval requests. An admin or an approver can." The page also lists this same person under "can answer".
- Screenshot: `ui-shots/viewer-approval-detail.png`

### UI-6. "Files is off" sends a viewer to Configuration, which bounces to Home
- Severity: low
- Steps: as viewer, open `/file` (agent-fs is not configured). Click "Open Configuration".
- Expected: the link is hidden for a role without the configuration section (the sidebar already uses `useCanSeeHref`).
- Actual: the link shows and lands silently on `/`.
- Screenshot: `ui-shots/viewer-file-open-configuration.png`

### UI-7. New role form keeps a stale server error after the name changes
- Severity: nit
- Steps: as admin, `/settings/roles/new`. Enter `ui-probe-zero`, click Create role ("Role name already exists"). Change the name to `  UI-Probe Custom 1 `, click Create role.
- Expected: the old server error clears, only the format hint shows.
- Actual: "Role name already exists" stays at the top next to the format error until a valid save.
- Screenshot: `ui-shots/admin-new-role-stale-error.png`

## Suspicious

- S-1 (SES/ADM, API-side). A user with no `task.read.own` (role `ui-probe-zero`, verbs only `checklist.write.own`, `favorite.write.own`) gets 200 from `GET /api/tasks` and `GET /api/tasks/06860188-...` for a task with no owner (created with the operator key). The same holds for the Sessions-only role. The GET route declares no permission. Owner-less tasks are visible to every user. Check against the intended rule.
- S-2. A connection switch through `?apiUrl=&apiKey=` renders the page with the old connection behind the "Name This Connection" dialog. The old role's redirect decides the landing page: after zero, the Sessions-only person landed on `/settings/appearance`, and the viewer landed on `/sessions`. A reload fixes it.
- S-3 (APR). No built-in non-admin role holds `approval.respond`. The requester sees the Approvals page, and an approval can list a requester or viewer as approver, but neither can ever answer. The create call accepts such approvers with no warning.
- S-4 (TTL). Clearing a Title (empty or whitespace only) stores `title: ""` and `role: ""`. A person that never had a Title returns no `title` key. Check that prompts and approval role matching treat `""` as no Title. (On this 2.16.4 API the UI writes `role`. The server also stores `title`.)
- S-5. The admin "Name your organization" modal has no close or skip. On a fresh install the admin cannot reach any page (Roles, People) until they write `SWARM_ORG_NAME`.
- S-6. The role Delete dialog keeps "Delete" enabled when it says "1 person holds this role. Give them another role first." The server refuses with "Role still has holders" shown in the dialog, so nothing breaks.
- S-7. Phone Sessions "No group" says "Every session has a group." for a person with zero groups and no listed sessions.
- S-8. The phone menu "Setup required" sheet shows worker setup commands (docker compose, Kubernetes) to a Sessions-only person who cannot act on them.

## Checked and fine

- Requester, viewer sidebar: Home, Sessions, Pages, Apps, Approvals, Agents, Tasks, Settings. Hidden pages (`/workflows`, `/schedules`, `/settings/roles`, `/people`, `/settings/configuration`, `/scripts`, `/memory`, `/usage`, `/skills`, `/debug`) redirect to `/`.
- Sessions-only sidebar: Sessions and Settings only. `/`, `/tasks`, `/agents`, `/approval-requests`, `/workflows/<id>`, `/schedules/<id>`, `/settings/roles/rbac-role-admin`, `/people/<id>`, `/tasks/<id>/lineage` redirect to `/sessions`. `/tasks/<own id>` opens (guard is tasks or sessions).
- Zero-sections role: lands on `/settings/appearance` with only Servers and Appearance. The command palette lists only those two. No redirect loop.
- Breadcrumb "Tasks" on a task page is plain text (not a link) for the Sessions-only person.
- Viewer: no session composer ("Your role can read sessions but not start them"), desktop and phone. Approval detail has no answer controls.
- Auditor: foreign session and task blocked until the "All users" switch is on. With it on, the foreign task opens read-only (More actions has only copy, raw log, open session, lineage).
- Operator key: all pages and detail deep links open. "Who are you?" picker, then Access card with the auditor switch enabled. Adding auditor asks for confirmation and warns that every token of the person is revoked (cancelled).
- Admin Roles list: built-in and custom roles, page and holder counts. Built-in role detail is read-only (no Save, no Delete).
- Create role: empty name refused, reserved name `admin` gives "Role name is reserved", duplicate gives "Role name already exists". Valid create navigates to the detail page.
- Two tabs on one role: the stale tab gets "Someone else changed this role while you edited it." with Save disabled. "Discard my changes" loads the server state.
- Delete a held role: server error shown in the dialog. After the holder moves, the dialog updates to "Nobody holds this role." Delete works, toast, back to the list. The old deep link shows "does not exist. It may have been deleted."
- Default role control shows `admin` (not changed). Invite dialog preselects Requester when the default is admin (matches plan Phase 7). Invite with a custom role says "Anyone with this link joins as ui-probe-sessions-only."
- People Access card: admin cannot add auditor ("Only the operator key can add this role"). Self-demotion opens "Give up your admin access?". Cancel reverts the select. Confirm saves, the tab follows at once (redirect to `/`, admin pages gone). Restored by the API.
- Last admin guard: not exercised live (5 admins on the shared stack, 3 belong to the API probe). The UI maps `last_admin` to "This is the last active admin. Make someone else an admin first." (`access-card.tsx`).
- Role upgrade while the tab is open: after reload the new pages show. Demotion plus reload redirects at once.
- Title: "  QA Lead  " saves trimmed. Whitespace only clears. Keyboard delete to empty clears. Value survives reload.
- Phone 390x844 as Sessions-only: sidebar sheet lists only Sessions and Settings. Hidden deep links redirect to `/sessions`. "New session" opens the composer.
- Command palette as requester: "ui-probe" finds only the own and owner-less tasks. "workflow", "roles", "people", "config", "secrets" give no results.

## Cleanup state

Left in place for the parent: the `ui-probe-*` people, roles `ui-probe-sessions-only` and `ui-probe-zero`, the tasks, workflow, schedule, approval and invite above. The viewer person has Title "" and roles [viewer]. The admin person is back to [admin]. The zero person holds `ui-probe-zero`. Browser session closed.
