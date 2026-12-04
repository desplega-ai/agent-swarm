# RBAC API probe report (api-probe)

Stack: http://localhost:3413 (2.16.4 + main), RBAC on, default role `admin` (builtin, no stored row; restored after the DEF test).
Scripts: `/tmp/rbac-e2e-probe/api-probe/` (`lib.ts` helper, `fixtures.json` ids and tokens of every api-probe person, role, agent, app and task).
Principals used: admin, admin2, requester, viewer, auditor (viewer + auditor), custom (`api-probe-custom`: Sessions & tasks manage, Approvals manage, Apps view, Automations manage), zero (`api-probe-zero`: no areas, only the two baseline verbs), titleadmin (viewer, Title `admin`), agentsmgr (`api-probe-agents`: Agents & runtime manage), configmgr (`api-probe-config`: Configuration manage), scriptsmgr (`api-probe-scripts`: Scripts manage), operator key, one agent token (`api-probe-agent`).

## Confirmed bugs

### ROLE-1 (high, escalation): "Agents & runtime: Manage" lets a custom role run shell on workers
- A custom role with only `agents-runtime: manage` gets `agent.profile.update.any`. With it the user writes `setupScript` on any agent, the lead included. `docker-entrypoint.sh:816` fetches `/api/agents/{id}/setup-script` and runs it as bash at worker boot.
- A worker holds the swarm credentials (API key or agent token, harness OAuth). So this custom role reaches operator-level power, the same reason the plan made `config.write.any` grant-all only.
- Repro: `PUT /api/agents/{agentId}/profile {"setupScript":"echo api-probe-setup-script"}` with the agentsmgr token. Script: `api-probe/powerful2.ts`.
- Expected: 403, or the script field kept grant-all only. Actual: 200, and the value is served at `GET /api/agents/{id}/setup-script` (readable by every user, viewer included).
- Decision needed: move `setupScript` (and maybe `claudeMd`/`toolsMd`, which steer an agent with operator power) behind a grant-all check, or say in the Roles UI that this level equals admin.

### ADM-1 (low): `POST /api/invites` ignores unknown body keys
- The body schema is not strict. `{"email":..., "roles":["viewer","auditor"]}` from admin2 returned 201 and the invitee got `requester` (the default), with no warning.
- It fails safe (no auditor grant), but a caller who sends `roles` believes it applied. `PUT /api/users/{id}/roles` is strict, so the two role writes disagree.
- Repro: `api-probe/inv2.ts`. Expected: 400 `Unrecognized key: roles` (or support `role` only, strictly). Actual: 201.

## Suspicious (needs a decision or a code read)

- **ROLE-2 Configuration Manage reaches API-process code.** `configuration: manage` grants `extension.write` + `extension.activate`. Inline bundles are refused live only because `EXTENSION_ALLOW_INLINE_INSTALL` is off (configmgr got 400 `inline_install_disabled`, not 403). With the flag on, a custom role can install and enable an extension. That code runs inside the API process with lead equivalence. The same area also grants `prompt-template.write` and `repo.exec-config.write`, which steer agents. Same class as ROLE-1.
- **APR-1 `approval.cancel.any` vetoes approvals the holder cannot answer.** custom (Approvals manage) is not an approver of a `roles:["admin"]` request, but `POST /api/approval-requests/{id}/cancel` returned 200 (`approvals.ts`, R7). A non-approver can kill an admin-only approval. Probably intended by the verb name, but the Roles UI shows it as part of "Approvals: Manage".
- **SES-1 Admin session privacy is soft.** A grant-all admin cannot read another user's task (`GET /api/tasks/{id}` 403, also with `scope=all`), but can mint a token for that user (`POST /api/users/{id}/mcp-tokens`, 200) and read it with that token (200). Only auditor targets are protected. The code comment in `setUserRoles` acknowledges admin minting. Decide whether session privacy against admins is a goal.
- **ADM-2 People directory open to every user.** The zero-verb role reads `GET /api/users` and `GET /api/users/{id}/events`: emails, roles, token ids, 4-char token previews and audit events of every person. The `people` page is grant-all only, but the plan says GET reads stay open, so this is by design. Worth a line in the Roles page note.
- **APP-1 Open KV and channel reads.** The zero-verb role reads `GET /api/kv/_/{ns}/{key}` for `agent:<id>`, `user:<otherUserId>` and free namespaces, and subscribes to `task:agent:<id>` realtime channels. Only `apps:*`, `mcp:overflow:*` and private families are gated. By design today ("reads open"), but `user:<id>` reads by other users look unintended.
- **APP-2 Realtime ticket is optional.** A WebSocket to `/api/realtime` with `Authorization: Bearer <user token>` connects with no ticket. The zero-verb role (which gets 403 on `POST /api/realtime/ticket`) connected. Each namespace still checks its own verb, so the effect is limited to APP-1 namespaces.
- **APP-3 Subscriptions are not re-checked after a role change.** `authorizeRoomNamespace` runs only on each op (`src/realtime/transport.ts:354`). A new subscribe after a demotion was denied live. Already-subscribed channels keep flowing per the code. This was not provable live: an app row write publishes no `app:<id>` event, so the control run also got 0 events.
- **MCP-1 `tools/list` is not filtered by role.** Every role sees all 8 user tools. Calls are gated. Also `script-get-types` has no verb while `script-search` needs `script.search`. A zero-verb user can read the type info of any global script (GET `/api/scripts` is open anyway).
- **DEF-1 "No role" cannot be built through the API.** `POST /api/users` always attaches the default role. `PUT /api/users/{id}/roles` needs exactly one main role. A no-role person (roles row count 0) exists only through DB edits or a deleted-role path, so that state was not probed live. `getUserGrant` returns an empty verb set for it (code read).
- **ROLE-3 Last-admin guard not reachable on the shared stack.** Two `ui-probe-*` admins exist, so a two-admin mutual demotion never hits `last_admin`. The mutual demotion run serialized correctly: the second request saw its caller already demoted and got 403 at admission. The true last-admin race needs an isolated stack.

## Checked and fine

- Admission matches every route's declared posture: 0 mismatches over 2898 calls (6 non-admin roles × 483 routes).
- `ungated` write routes are operator-only for non-grant-all users (all denied at admission).
- Only 5 non-admin writes returned 2xx with dummy bodies: `POST /api/realtime/ticket`, as designed.
- Secret masking: viewer, zero and requester never saw an agent-scope secret through `/api/config`, `/api/config/{id}`, `/api/config/resolved` (with `includeSecrets=true`) or `/api/agents/{id}`. `?resolveSecrets=true` on agent MCP servers returns 403. `GET /api/codex-oauth/accounts` returns 403.
- Session wall: requester, viewer, zero, custom and admin2 get 403 on 12 read and write routes of another user's task. Lists show only own tasks.
- Auditor read-all opt-in (`X-Swarm-Session-Scope: all` or `scope=all`): reads 200, writes (steer, title, cancel, shares, child task) 403. Other roles get nothing from the opt-in.
- Operator-granted role: an admin user cannot add auditor (to self or others), mint tokens or connector codes for an auditor, bind identities, or change an auditor's email or aliases (all 403).
- `X-Swarm-User-Id` is ignored for user tokens. `X-Agent-ID` with a user token is refused.
- Role lifecycle: stale `expected` gives 409 on PUT roles (`roles_changed`) and on PATCH role (`role_changed`). 8 parallel PUTs with the same `expected`: 1×200, 7×409. 6 parallel PATCHes: 1×200, 5×409.
- Built-in roles: PATCH and DELETE return 403. DELETE with holders returns 409.
- Role names: case, spaces, reserved names (built-ins, owner, operator, editor, member, guest) and names over 40 chars return 400. Unknown or uppercase names in PUT roles return 400. `verbs`, `grantsAll`, unknown areas and levels, and the `people`/`secrets` pages are refused.
- Live propagation: a role PATCH, a role removal and a demotion take effect on the next request of a live token (no cache). whoami updates at once.
- Default role: the operator key gets 403 (human-only). auditor, obs-lite-integration, unknown, uppercase, lowercase-key and agent-scope values return 400. A custom default applies to new people. Restored to builtin admin (row deleted, `source: builtin`).
- Title: titleadmin (viewer, Title `admin`) has `grantsAll: false`. A custom-role holder with Title `admin` is not an approver of `roles:["admin"]` or `users:["admin"]` requests.
- Approvals: no-verb voters are refused at admission. A non-holder with the verb gets "not one of this request's approvers". After the role is taken away, the vote is refused at once. `viewerCanRespond` matches.
- Apps: viewer and auditor (`app.read`) can read the app, rows and user-config, and get 403 on every write. requester and custom (`app.use`) can write rows. Nobody below admin can PATCH the app or write app KV. zero gets 403 on the app, rows and `apps:<id>` KV.
- Realtime: app channel, session presence and `publish` gates hold per verb and per session access.
- User MCP: every tool call matches the role's verbs and own-task scoping. Scripts run with `script-run` by a Scripts-manage role carry the user's grants (`kv_set`, `config_set`, `db_query`, `user_manage`, `profile_update`, `task_send` all 403 inside the script).
- Path and method tricks: trailing slash, `//`, `/./`, `..`, query and fragment variants keep the 403. Encoded or uppercase segments, absolute-form request lines and HEAD return 404, so the handler does not match either. A lowercase or mixed-case method returns 400.

## Sweep result

- Script: `/tmp/rbac-e2e-probe/api-probe/sweep.ts` (route postures from `dump-routes.ts` → `routes.json`, which imports the repo's `routeRegistry`). Results: `sweep-results.json`. Env: `ROLES=a,b,c` and `TAG=` select roles and the output name.
- Black-box candidate: replace the registry import with a checked-in posture list, or let the server expose `x-rbac` in OpenAPI, so the scenario needs no repo import.
- Method: each non-public route, dummy id `api-probe-missing-0000`, `{}` body. Expected admission is computed from whoami grants and the route's `rbac`. Admission deny is a 403 whose body says `Forbidden: admission`.
- Counts (6 roles): 2898 calls. PASS 1242, ADM_DENY 1632, HANDLER_403 20, SKIPPED 4 (risky no-param writes the role may call).
- Mismatches: **0**.
- Handler-level denials past admission: `GET /api/assets/key-audit` and `GET /api/slack/inbound/diagnostics` (operator only), `GET /api/codex-oauth/accounts` (secret read), `GET /api/fs/me` for roles without `fs.join.own`.

## State left on the stack (all api-probe owned)

- People `api-probe-*` (12 active, 2 invited, 1 `api-probe-defaulted`). Roles `api-probe-custom`, `-zero`, `-agents`, `-config`, `-scripts`, `-admin`, `-ok1` (the last two have no holders).
- One role named `admins` was created by mistake without the prefix and deleted at once.
- Agent `api-probe-agent`, with a setupScript and an agent-scope secret config `API_PROBE_SECRET`.
- App `api-probe-app`. KV namespace `api-probe-ns` plus key `k1` in `agent:<probe agent>`, `user:<api-probe-admin>` and `app:api-probe-fake`. Approval requests r1 to r7. Tasks from admin, requester and custom (requester's task cancelled).
- The default role is back to builtin `admin`. admin, admin2, viewer and titleadmin are back to their starting roles.
