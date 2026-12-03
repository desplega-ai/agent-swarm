# Server RBAC test coverage

Revision `1cf83a74a92ed13ab61cddc90eb5f1d88a7e0dc2`. Static review of committed source and assertions. No server, test suite, or live probe ran.

**I found no committed test that checks every HTTP operation as each role.** OpenAPI lists **521 operations on 413 paths**. Of 483 operations with bearer security, 200 declare a verb, 100 declare `ungated`, and 183 omit a posture. The other 38 use separate authentication or public handlers. The inventory below gives the source for every operation.

The area scenario pairs selected operations with a custom role and a viewer. The strict E2E counter records method and template, without principal or decision. Session tests cover a separate, narrower matrix of resource relationships. See `scripts/e2e/scenarios/rbac-area-levels.ts:493,585`, `scripts/e2e/coverage.ts:316`, and `src/tests/session-route-posture.test.ts:370`.

**Reading the table.** Covered means a committed assertion proves the stated behavior. Partly identifies a missing dimension. Not covered means I found no assertion for the stated combination. Risk rates the consequence of a regression. References beginning with `E/` denote `scripts/e2e/scenarios/`. `T/` denotes `src/tests/`. HTTP denials below use a JSON `error` field unless specified.

| id | invariant | source | existing tests | coverage | risk | proposed test (API scenario or unit, one line) |
|---|---|---|---|---|---|---|
| ADM-01 | Protected operations require a recognized credential. A missing or invalid bearer gets 401 Unauthorized. Public route matches delegate authentication to the handler. | src/http/core.ts:530; src/http/route-def.ts:210 | E/auth.ts:8; T/user-token-routes.test.ts:406 | partly, selected public and protected operations | high | Check the independent public-operation inventory and use mock callbacks for separate credentials. |
| ADM-02 | With RBAC enabled, a scoped user needs the declared verb, including on GET. Otherwise 403 `Forbidden: admission: missing permission '<primary>'`. | src/http/core.ts:622; src/rbac/admission.ts:44 | T/rbac-admission.test.ts:223,380; T/rbac-route-verbs-e2e.test.ts:98; E/rbac-area-levels.ts:585 | partly, no all-operation matrix | high | Pair a legitimate caller with a role lacking the verb for each protected operation. |
| ADM-03 | An alternative verb admits the operation. Field, session and ownership guards still decide the requested action. | src/rbac/admission.ts:19; src/http/repos.ts:107,235; src/http/realtime.ts:21; src/http/apps.ts:652 | E/rbac-area-levels.ts:228,337; T/rbac-admission.test.ts:865; T/apps-rbac.test.ts:236 | partly, the single-verb repo probe uses a missing repo | high | Compare allowed, refused and mixed updates on an existing repo. Check the stored values. |
| ADM-04 | With no declared verb, scoped users pass GET/HEAD admission. Other methods get 403 `Forbidden: admission: route has no permission verb (operator-only)`. Includes unknown operations and protected ungated writes. | src/rbac/admission.ts:53; src/http/core.ts:627 | T/rbac-admission.test.ts:247,266,456; T/rbac-admission-e2e.test.ts:258 | covered at decision level, partly on wire | high | Classify every protected ungated write. Require the admission error and an unchanged fixture. |
| ADM-05 | OPTIONS returns 204 with no body before ordinary bearer checks. A recognized controller credential receives 403 first. HEAD still needs an exact method match to select a registered handler. | src/http/core.ts:484,492; src/http/utils.ts:670 | T/http-api-integration.test.ts:161; T/rbac-admission.test.ts:247; T/agent-session-tokens.test.ts:420 | partly, ordering and complete response unpaired | medium | Use representative protected read and write fixtures. Assert method-specific status, empty body where applicable, and no mutation. |
| ADM-06 | First matching method and path pattern supplies the posture. Segment parsing removes the query and empty segments. Some core endpoints use exact raw URLs. | src/http/route-def.ts:233,427; src/http/utils.ts:160,670; src/http/core.ts:498,536 | T/runtime-token-auth.test.ts:321 covers guarded query duplicates; T/session-route-posture.test.ts:370 covers scoped paths | partly, no registry-wide matcher consistency assertion found | high | Unit-test that the handler and admission select the same definition for canonical and alternate representations, including literal/parameter overlaps. |
| ADM-07 | Effective roles supply the grant. Grant-all or disabled RBAC skips user admission; authentication and resource restrictions still apply. A viewer can write some personal state. | src/be/rbac-roles.ts:34,72,342; src/http/core.ts:623,648; src/rbac/admission.ts:30 | T/rbac-admission.test.ts:366,442,584,666,813; T/session-sharing.test.ts:600 | covered | high | Keep an owned-write positive control beside a forbidden viewer write. |
| ADM-08 | A profile Title has no input to HTTP or MCP admission. A user with Title admin and only a viewer grant must retain viewer access. | src/be/rbac-roles.ts:342; src/http/core.ts:624; src/server-user.ts:107 | E/workflow-approvals.ts:409 tests title versus approver eligibility; E/platform-users.ts:111 tests alias handling | partly, no paired HTTP/MCP privileged-write proof for that literal Title found | high | Give a viewer Title admin, then compare their HTTP and MCP decisions with a viewer control. |
| ADM-09 | Ordinary scoped admission records the user and decision. Grant-all bypasses that admission record. An admission allow can precede a resource-level refusal. | src/http/core.ts:625,633,648; src/server-user.ts:107,115 | T/rbac-admission.test.ts:456; T/rbac-mcp-admission-e2e.test.ts:223,264; T/session-route-posture.test.ts:370 | covered at selected gates | medium | Assert admission and handler outcomes separately for one shared resource. |
| MCP-01 | User MCP requires an active user bearer on each request. Another user's transport, an absent token, or a revoked token receives 401 Unauthorized. | src/http/mcp-user.ts:17,30,53,61 | T/mcp-user-route.test.ts:202,217,236,254; E/platform-users.ts:949 | covered for listed cases | high | Reuse an open transport after account suspension, then check a second active account as a control. |
| MCP-02 | User tools manually check admission. A missing verb yields a tool error with `Forbidden: admission: missing permission`. A verb-less read-only tool passes; a verb-less write fails. | src/server-user.ts:100,124,165; src/rbac/admission.ts:61 | T/rbac-admission.test.ts:307,341,351; T/rbac-mcp-admission-e2e.test.ts:242; T/mcp-user-route.test.ts:270 | partly, no invariant tying every future registration to a gate | high | Reconcile negotiated tool names with a reviewed permission table and exercise every callback through MCP. |
| MCP-03 | Send, cancel and steer require `task.create.own`, `task.cancel.own` and `task.steer.own`. Steering registration follows its flag. Cancellation also checks ownership. | src/server-user.ts:157,204,291; src/tools/cancel-task.ts:121 | T/rbac-mcp-admission-e2e.test.ts:230,246; T/steer-task-tool.test.ts:217; T/steering-enabled.test.ts:213 | covered, steering denial uses the registered callback | high | Assert a refused steering call leaves the queue unchanged through the transport. |
| MCP-04 | Verb-less list and detail tools admit an empty grant. List filters by requester; detail checks ownership and returns a tool error for a foreign task. | src/server-user.ts:178,191; src/tools/get-tasks.ts:179; src/tools/get-task-details.ts:440; src/tools/task-tool-ctx.ts:57 | T/rbac-mcp-admission-e2e.test.ts:257; T/mcp-user-route.test.ts:456 | covered for own reads and filtered lists | high | Include foreign detail and search results in the empty-grant fixture. |
| MCP-05 | Script search and run need `script.search` and `script.run`. Type lookup is read-only. User code mode looks up global named scripts. | src/server-user.ts:220,242,270; src/be/scripts/user-code-mode.ts:55,90 | E/mcp-user-code-mode.ts:92,109,181,191; E/rbac-role-management.ts:399 | partly, no complete scope-by-grant matrix | high | Seed global and agent-scoped scripts with distinct test metadata. Verify search, types and run visibility. |
| MCP-06 | The next MCP and HTTP calls read the current grant. Editing a held role can remove authority from the same bearer and open transport. | src/server-user.ts:107; src/http/core.ts:624 | E/rbac-role-management.ts:392,433,443; T/rbac-mcp-admission-e2e.test.ts:230 | covered for role edits | high | Extend to reassignment of the primary role and removal of an extra role. |
| MCP-07 | Event registration requires the feature and a token ID. Subscriptions bind to the opening token and user. Revoking the token stops delivery. | src/server-user.ts:148; src/be/mcp-events/protocol.ts:154,220,291 | E/mcp-user-events.ts:183,236; T/mcp-user-events.test.ts:668,697 | covered for explicit revocation | high | Check delivery after credential revocation caused by granting auditor. |
| TOK-01 | Expired, revoked or unknown user tokens fail resolution. REST also rejects absent, inactive and merging users. MCP checks that the user exists and is active. | src/be/users.ts:624; src/http/auth.ts:57,72; src/http/mcp-user.ts:30 | T/user-token-rest-auth.test.ts:291; T/mcp-user-route.test.ts:217,236; T/user-merge-jobs.test.ts:540; E/mcp-user-code-mode.ts:131 | partly, no same-credential lifecycle proof across transports | high | Check the previously valid bearer after suspension, during merge and after source deletion, across REST and an open MCP session. |
| TOK-02 | Mint returns plaintext once; ordinary reads expose summaries. Revocation checks the target and token pair; a mismatch gets 404. Subsequent use gets 401. | src/http/users.ts:504,1291,1551; src/be/users.ts:569,624 | T/user-token-routes.test.ts:103,141; E/platform-users.ts:844,911,941 | covered for ordinary users | high | Preserve the wrong-target control and check that its token still works. |
| TOK-03 | Only the operator can add auditor. Adding it invalidates pre-grant tokens and unused codes inside the role transaction. Keeping auditor does not revoke fresh credentials. | src/be/rbac-roles.ts:515,548; src/be/users.ts:592 | T/operator-granted-credentials.test.ts:242,261,294,309; T/operator-granted-role-wire.test.ts:196; T/session-sharing.test.ts:637 | covered at storage and selected wire boundaries | high | Verify the old bearer fails on its existing MCP transport and REST, while a fresh operator-issued bearer can authenticate. |
| TOK-04 | Other users cannot mint an auditor credential or bind an identity to the auditor. Self-service needs a live token. Violations get 403 mentioning the operator key. | src/be/rbac-roles.ts:328; src/http/users.ts:863,875,1302 | T/operator-granted-role-wire.test.ts:95,118,134; T/operator-granted-credentials.test.ts:405,431,442 | covered | high | Retain the race and post-grant self-service controls. |
| TOK-05 | Explicit token revocation requires a matching user and token after ordinary admission and actor checks. Auditor-specific authorization for revocation is unspecified in this handler. | src/http/users.ts:553,1551; src/http/operator-actor.ts:45 | E/platform-users.ts:911; T/operator-granted-role-wire.test.ts:95 covers mint | not covered for explicit revocation against an auditor by another grant-all user | medium, availability | Record the intended revoker set, then assert status and subsequent token usability for each actor. |
| TOK-06 | A bare operator key resolves to operator. A verified page session can narrow it to a user or guest. An agent bearer does not become an operator on human role-management routes. | src/http/auth.ts:34; src/http/user-roles.ts:254; src/http/request-principal.ts:200 | E/rbac-role-management.ts:374; T/agent-session-tokens.test.ts:150; T/page-guest-session.test.ts:287 | partly across human-only operations | high | Check principal-kind rejection on human identity and credential operations, with a bare operator positive control. |
| TOK-07 | User and guest callers cannot assume worker identity. An explicitly marked route may accept a user naming an agent with grant-all or `agent.act.any`, or with RBAC off. Worker MCP rejects user identity. | src/http/session-access.ts:298; src/http/core.ts:552 | T/session-route-posture.test.ts:593,620; T/session-sharing-routes.test.ts:151 | partly across marked operations | high | Inventory the routes that allow a user to name an agent and pin the permitted principal for each. |
| TOK-08 | An agent credential supplies agent/runtime identity. Conflicting headers or page identity get 403. Duplicate guarded query keys get 400. Runtime/worker source tasks must belong to that agent. | src/http/core.ts:561,580,589; src/be/users.ts:997 | T/runtime-token-auth.test.ts:149,321,531,708; T/agent-session-tokens.test.ts:274 | covered for these controls | high | Keep task, worker and runtime token fixtures distinct. |
| TOK-09 | Worker-token management requires operator or user authority. A scoped user also needs `agent.token.manage`, `agent.act.any` and `config.read.secrets` for a non-elevated target. A lead target requires grant-all. Missing privileges get 403. | src/http/sessions.ts:336,361,381,392,434 | T/agent-session-tokens.test.ts:150,217; T/runtime-token-auth.test.ts:659 | covered for mint and lead-target rotation/revocation; partly for non-lead targets missing one prerequisite | high | Apply the same insufficient-grant controls to rotation and revocation and check that the original credential remains usable. |
| TOK-10 | Rotation has a grace period. Revoking a worker or runtime invalidates child credentials. An expired or revoked session token yields 401. Controller tokens get a socket-only 403 on HTTP. | src/be/users.ts:815,838,939,954,997; src/http/core.ts:484 | T/agent-session-tokens.test.ts:178,301,339,420; T/runtime-token-auth.test.ts:718,771 | covered | high | Preserve parent/child expiry and independent-agent controls. |
| TOK-11 | Agent script runs use an agent-bound credential and revoke it on exit. System runs without an executing agent use the operator fallback. The default backstop is 15 minutes. | src/be/scripts/run-credential.ts:18,48,81 | T/script-api-credential.test.ts:72,87,102,127,142,155; E/script-runs-durable.ts:488 | partly, selected cleanup tests depend on sandbox availability | high | Verify that a missing execution owner fails according to the agreed policy, separately from intentional system runs. |
| TOK-12 | A user script gets a short-lived user credential, no agent identity, and empty connection and egress bindings. The token expires or is revoked at run end. | src/be/scripts/run-credential.ts:99,114,129; src/be/users.ts:541,624 | E/mcp-user-code-mode.ts:116,131,154,181 | partly, expiry and role denial at launch differ from authorization inside an ongoing run | high | Use a restricted user run, confirm one permitted nested operation, remove its grant, then assert a later call cannot change the fixture. |
| CFG-01 | Ordinary config upsert/reload needs `config.write.any`; delete needs `config.delete.any`. Handler allows operator, admitted user or lead. Guests and ordinary workers receive 403. The role editor excludes both verbs. | src/http/config.ts:180,204,271,365,421,450; src/rbac/permission-areas.ts:139 | T/rbac-wire-e2e.test.ts:156,220; E/platform-agent-token-permissions.ts:66; T/config-session-auth.test.ts:134 | partly, no complete requester/viewer and write/reload/delete matrix found | high | Use inert config and verify its value, presence and reload side effects after each denied operation. |
| CFG-02 | Human-only keys reject pages, agents and the operator key with 403. With RBAC enabled a direct user needs grant-all. The default-role key keeps that condition with RBAC disabled. | src/http/config.ts:220,233,238,598 | E/rbac-default-role.ts:178,347,385,407; T/page-guest-session.test.ts:287 for separate read behavior | covered for default-role controls | high | Check each human-only key on both upsert and deletion. |
| CFG-03 | Config GET defaults to masking. With explicit secret inclusion, RBAC-enabled users need grant-all or `config.read.secrets`. Denied reveal returns 200 with masked values; metadata can remain visible. Eligible users with RBAC off can read secrets. | src/http/config.ts:74,104,144,488,568,587 | T/rbac-admission-e2e.test.ts:196,303,354; E/platform-config.ts:119,132,186 | partly, no single restricted-user assertion across all projections and role transitions | high | Check list, by-ID and resolved responses using unique fixture values before and after a role change. |
| CFG-04 | Operator and authorized lead can read secrets. A non-lead worker/runtime reads its own resolved scope, excluding repo secrets. Non-lead task tokens and guests get masked values. | src/http/config.ts:74,91,116,482; src/http/core.ts:597 | T/agent-session-tokens.test.ts:398,420; T/runtime-token-auth.test.ts:736,830; T/page-guest-session.test.ts:287 | covered for these distinctions | high | Include colliding keys across global, agent and repo scopes to retain precedence coverage. |
| CFG-05 | A script-run agent credential may reveal raw list/by-ID rows it already holds. Other secret rows stay masked, as do reads without explicit inclusion. | src/http/config.ts:128,144,151 | T/script-run-config-scope.test.ts:98,111,152,171,188,198 | covered | high | Preserve the ordinary worker-token control against the same rows. |
| CFG-06 | Other secret consumers can refuse disclosure outright. Script API secrets and resolved MCP credentials have separate verbs. Workflow server-side input references require full secret-read scope. | src/http/mcp-servers.ts:235,324; src/http/scripts.ts:549,1393; src/http/workflows.ts:772,1018 | T/rbac-admission-e2e.test.ts:206,215,320,331; E/workflow-input-refs.ts:172 | partly, no common negative fixture across consumers | high | Check the exact refusal and absence of seeded values across each distinct response contract. |
| CFG-07 | Credential-pool reads require full secret-read scope. A writer also needs that scope to modify pool entries. Refusal gets 403. | src/http/pool-keys.ts:85,118,212 | T/config-pool-keys.test.ts:199,353,380 | covered | high | Preserve the writer-without-secret-read control. |
| CFG-08 | The environment-presence operation returns booleans. It enforces a maximum number of keys and returns 400 for excess. | src/http/config.ts:515,520,535 | E/platform-config.ts:300; T/slack-empty-icon-config.test.ts:103 | partly, boolean behavior tested | medium | Assert exact boolean-only payloads for a restricted user and the error for an oversized key list. |

## Top 10 gaps

1. **High, operation-by-role coverage.** The 521-operation inventory and the role catalog never meet in one committed authorization test. A declaration can be present and incorrect.
2. **High, account retirement on open transports.** REST tests cover a pending merge. MCP tests cover suspended accounts and revoked tokens separately. The same lifecycle transition lacks a paired assertion.
3. **High, permissions inside a user script.** Tests cover run admission, identity, expiry and cleanup. I found no assertion for a nested operation losing its grant while the run continues.
4. **High, alternate verbs on existing resources.** The repo test isolates the secondary verb but expects 404. That proves admission only. It cannot establish field-level isolation or atomic refusal.
5. **High, secret reads after a grant change.** The requester-list test checks the mask and permission change. No single scenario verifies all three config projections with the same restricted credential.
6. **High, auditor grant on existing channels.** Storage and race tests cover credential revocation. MCP, event and socket tests cover ordinary revocation. The combined grant transition deserves a wire test.
7. **High, dispatch consistency.** The decision helper covers unknown operations and HEAD. The tests do not establish that all protected handlers and public exceptions select matching policies for alternate path forms.
8. **High, a common gate for user MCP.** An exact tool-name test exists. Each callback must still invoke admission itself. Adding a name to the expected list proves visibility only.
9. **High, Title and principal-kind controls.** Approval tests separate Title from role. Role administration rejects agents. A representative cross-surface test should also cover a viewer titled admin and real worker tokens.
10. **Medium, explicit revocation of an auditor credential.** The implementation distinguishes minting from revoking. The expected authority to revoke another person's auditor token needs an explicit policy and test.

## Sweep scenario design

1. **Reconcile operation identities offline.** Use method and template from committed OpenAPI. Join the route definitions for `permission`, `alsoAdmits`, `ungated`, auth and session metadata. OpenAPI emits bearer security but omits RBAC posture. Some definitions use loops. Keep an independent expected-policy manifest under review. Deriving both expected and observed decisions from the same declaration misses incorrect verbs. See `src/http/openapi.ts:47,77`, `src/http/route-def.ts:392` and `scripts/check-rbac-coverage.ts:239`.
2. **Use separate role fixtures.** Include admin, requester, viewer, an empty grant, custom single-area roles and valid primary-plus-extra combinations. Derive role membership from the role catalog and compare it with pinned built-in expectations. Viewer has legitimate personal writes. Auditor requires explicit membership for cross-user session reads. Mint auditor test tokens after assignment. See `src/be/rbac-roles.ts:34,72,94,105,130`, `T/session-sharing.test.ts:600` and `E/rbac-area-levels.ts:23`.
3. **Check admission independently.** For an ordinary protected user request, grant-all passes admission. Otherwise one declared verb must match. With no verb, only GET/HEAD pass this layer. Keep a second expectation for handler authorization. Protected ungated writes and public mutations have different entry paths. Register an explicit case for all seven definitions with alternate verbs.
4. **Exercise behavior with local fixtures.** Use the project's isolated E2E harness, real bearer resolution and both storage engines. Supply a valid resource, payload and owner relationship. Assert the exact error, protected fields and unchanged stored state on refusal. On success, check the intended read or mutation. A fixture-specific 400/404 can prove arrival at a handler, but must count separately from successful use. Restore state between role cases.
5. **Model special contracts.** Give callbacks, public exchanges and proxies their own credential fixtures. Mock integrations, reload effects and outbound delivery. Supply fixtures for uploads, streams, redirects, deletes, credentials issued once and endpoints requiring agent identity. Include role assignment, session sharing, own/foreign resources, field-dependent actions, config masking, feature switches and token lifetime. Exercise HEAD/OPTIONS and non-registry core operations explicitly. Use negotiated MCP calls for tools and events.
6. **Fail on omissions.** Report operation, role, principal kind, expected admission, expected handler result, observed result and test evidence. Require every registered operation to map to a fixture or a specific alternate protocol test. Track assertions about data and state separately from mere route hits. UI specs can check presentation; the server suite must establish authorization. See `scripts/e2e/coverage.ts:316` and `packages/ui-e2e/specs/role-sections.spec.ts:216`.

<details>
<summary>Route inventory, 521 operation declarations with source lines</summary>

This cross-reference records declarations at the reviewed revision. The invariant table above gives the test evidence for each admission rule. An inventory entry alone establishes no runtime coverage.

| Method and template | Bearer admission | Declared posture | Source |
|---|---|---|---|
| `GET /api/active-sessions` | protected | no verb declared | `src/http/active-sessions.ts:26` |
| `POST /api/active-sessions` | protected | explicit ungated | `src/http/active-sessions.ts:64` |
| `DELETE /api/active-sessions/by-task/{taskId}` | protected | explicit ungated | `src/http/active-sessions.ts:79` |
| `DELETE /api/active-sessions/{id}` | protected | explicit ungated | `src/http/active-sessions.ts:94` |
| `PUT /api/active-sessions/heartbeat/{taskId}` | protected | explicit ungated | `src/http/active-sessions.ts:109` |
| `PUT /api/active-sessions/provider-session/{taskId}` | protected | explicit ungated | `src/http/active-sessions.ts:125` |
| `POST /api/active-sessions/cleanup` | protected | explicit ungated | `src/http/active-sessions.ts:145` |
| `POST /api/active-sessions/recover-orphaned-tasks` | protected | explicit ungated | `src/http/active-sessions.ts:166` |
| `POST /api/agents/{id}/delete` | protected | `agent.lifecycle.manage` | `src/http/agent-lifecycle.ts:50` |
| `POST /api/agents/{id}/restore` | protected | `agent.lifecycle.manage` | `src/http/agent-lifecycle.ts:73` |
| `GET /api/agent-history` | protected | `agent.lifecycle.manage` | `src/http/agent-lifecycle.ts:91` |
| `POST /api/mcp-bridge` | protected | explicit ungated | `src/http/mcp-bridge.ts:186` |
| `POST /ping` | protected | explicit ungated | `src/http/core.ts:434` |
| `POST /close` | protected | explicit ungated | `src/http/core.ts:462` |
| `GET /api/apps/{id}/user-config` | protected | `app.use` or `app.read` | `src/http/apps.ts:302` |
| `PUT /api/apps/{id}/user-config` | protected | `app.use` | `src/http/apps.ts:326` |
| `GET /api/apps` | protected | explicit ungated | `src/http/apps.ts:347` |
| `POST /api/apps` | protected | `app.manage` | `src/http/apps.ts:393` |
| `GET /api/apps/catalog` | protected | explicit ungated | `src/http/apps.ts:370` |
| `GET /api/apps/{id}/versions` | protected | `app.manage` | `src/http/apps.ts:410` |
| `GET /api/apps/{id}/versions/{version}` | protected | `app.manage` | `src/http/apps.ts:424` |
| `POST /api/apps/{id}/rollback` | protected | `app.manage` | `src/http/apps.ts:447` |
| `GET /api/apps/{id}/export` | protected | `app.manage` | `src/http/apps.ts:472` |
| `POST /api/apps/import` | protected | `app.manage` | `src/http/apps.ts:509` |
| `GET /api/apps/{id}` | protected | `app.use` or `app.read` | `src/http/apps.ts:531` |
| `PUT /api/apps/{id}` | protected | `app.manage` | `src/http/apps.ts:554` |
| `PATCH /api/apps/{id}` | protected | `app.manage` | `src/http/apps.ts:580` |
| `DELETE /api/apps/{id}` | protected | `app.manage` | `src/http/apps.ts:595` |
| `POST /api/apps/{id}/models/{model}/rows` | protected | `app.use` | `src/http/apps.ts:612` |
| `GET /api/apps/{id}/models/{model}/rows` | protected | `app.use` or `app.read` | `src/http/apps.ts:652` |
| `POST /api/apps/{id}/models/{model}/rows/bulk` | protected | `app.use` | `src/http/apps.ts:629` |
| `GET /api/apps/{id}/models/{model}/rows/{rowId}` | protected | `app.use` or `app.read` | `src/http/apps.ts:667` |
| `PATCH /api/apps/{id}/models/{model}/rows/{rowId}` | protected | `app.use` | `src/http/apps.ts:684` |
| `DELETE /api/apps/{id}/models/{model}/rows/{rowId}` | protected | `app.use` | `src/http/apps.ts:699` |
| `GET /api/apps/{id}/queries/{name}` | protected | `app.use` or `app.read` | `src/http/apps.ts:716` |
| `POST /api/apps/{id}/actions/{name}` | protected | `app.use` | `src/http/apps.ts:813` |
| `GET /api/apps/{id}/action-runs/{runId}` | protected | `app.use` | `src/http/apps.ts:833` |
| `POST /api/apps/{id}/sync` | protected | `app.use` | `src/http/apps.ts:856` |
| `POST /api/db-query` | protected | explicit ungated | `src/http/db-query.ts:197` |
| `POST /api/agents` | protected | explicit ungated | `src/http/agents.ts:204` |
| `GET /api/agents` | protected | no verb declared | `src/http/agents.ts:431` |
| `PATCH /api/agents/{id}/harness-provider` | protected | `config.write.any` | `src/http/agents.ts:224` |
| `GET /api/agents/{id}/runtime` | protected | no verb declared | `src/http/agents.ts:275` |
| `PATCH /api/agents/{id}/runtime` | protected | `config.write.any` | `src/http/agents.ts:322` |
| `PUT /api/agents/{id}/name` | protected | `agent.profile.update.any` | `src/http/agents.ts:468` |
| `GET /api/agents/{id}/setup-script` | protected | no verb declared | `src/http/agents.ts:471` |
| `GET /api/agents/{id}/runtime-instances` | protected | no verb declared | `src/http/agents.ts:495` |
| `GET /api/agents/{id}/task-activity` | protected | no verb declared | `src/http/agents.ts:516` |
| `PUT /api/agents/{id}/profile` | protected | `agent.profile.update.any` | `src/http/agents.ts:593` |
| `PUT /api/agents/{id}/activity` | protected | explicit ungated | `src/http/agents.ts:606` |
| `GET /api/agents/{id}` | protected | no verb declared | `src/http/agents.ts:609` |
| `PUT /api/agents/{id}/credential-status` | protected | explicit ungated | `src/http/agents.ts:664` |
| `GET /api/agents/{id}/credential-status` | protected | no verb declared | `src/http/agents.ts:667` |
| `GET /api/agents/{id}/profile-check` | protected | no verb declared | `src/http/agents.ts:680` |
| `GET /api/agents/credential-status` | protected | no verb declared | `src/http/agents.ts:696` |
| `POST /api/used-by` | protected | `config.write.any` | `src/http/used-by.ts:64` |
| `GET /api/ranking` | protected | `config.write.any` | `src/http/ranking.ts:81` |
| `POST /api/ranking/opt-in` | protected | `config.write.any` | `src/http/ranking.ts:103` |
| `POST /api/ranking/opt-out` | protected | `config.write.any` | `src/http/ranking.ts:119` |
| `GET /api/config/resolved` | protected | no verb declared | `src/http/config.ts:298` |
| `GET /api/config/env-presence` | protected | no verb declared | `src/http/config.ts:325` |
| `POST /api/config/reload` | protected | `config.write.any` | `src/http/config.ts:365` |
| `GET /api/config/{id}` | protected | no verb declared | `src/http/config.ts:368` |
| `DELETE /api/config/{id}` | protected | `config.delete.any` | `src/http/config.ts:450` |
| `GET /api/config` | protected | no verb declared | `src/http/config.ts:387` |
| `PUT /api/config` | protected | `config.write.any` | `src/http/config.ts:421` |
| `POST /api/approval-requests` | protected | explicit ungated | `src/http/approval-requests.ts:451` |
| `GET /api/approval-requests` | protected | no verb declared | `src/http/approval-requests.ts:537` |
| `GET /api/approval-requests/{id}` | protected | no verb declared | `src/http/approval-requests.ts:457` |
| `POST /api/approval-requests/{id}/respond` | protected | `approval.respond` | `src/http/approval-requests.ts:506` |
| `POST /api/approval-requests/{id}/cancel` | protected | `approval.cancel.any` | `src/http/approval-requests.ts:534` |
| `GET /api/assets/key-audit` | protected | no verb declared | `src/http/assets.ts:57` |
| `GET /api/assets` | protected | no verb declared | `src/http/assets.ts:71` |
| `POST /api/assets/mappings` | protected | explicit ungated | `src/http/assets.ts:116` |
| `PATCH /api/assets/app/{id}/key` | protected | `app.manage` | `src/http/assets.ts:157` |
| `PATCH /api/assets/script/{id}/key` | protected | `script.global.write` | `src/http/assets.ts:169` |
| `PATCH /api/assets/{entityType}/{id}/key` | protected | explicit ungated | `src/http/assets.ts:183` |
| `GET /api/budgets` | protected | no verb declared | `src/http/budgets.ts:50` |
| `GET /api/budgets/refusals` | protected | no verb declared | `src/http/budgets.ts:61` |
| `GET /api/budgets/{scope}/{scopeId}` | protected | no verb declared | `src/http/budgets.ts:78` |
| `PUT /api/budgets/{scope}/{scopeId}` | protected | `budget.write` | `src/http/budgets.ts:106` |
| `DELETE /api/budgets/{scope}/{scopeId}` | protected | `budget.write` | `src/http/budgets.ts:121` |
| `POST /api/codex-oauth/device` | protected | `config.write.any` | `src/http/codex-oauth-device.ts:60` |
| `POST /api/codex-oauth/device/{flowId}/poll` | protected | `config.write.any` | `src/http/codex-oauth-device.ts:76` |
| `GET /api/codex-oauth/accounts` | protected | no verb declared | `src/http/codex-oauth-accounts.ts:32` |
| `DELETE /api/codex-oauth/accounts/{slot}` | protected | `config.delete.any` | `src/http/codex-oauth-accounts.ts:50` |
| `POST /api/oauth/keep-warm/codex` | protected | explicit ungated | `src/http/codex-oauth-keep-warm.ts:91` |
| `PUT /api/codex-oauth/slots/{slot}/credentials` | protected | explicit ungated | `src/http/codex-oauth-slots.ts:66` |
| `DELETE /api/codex-oauth/slots/{slot}/credentials` | protected | explicit ungated | `src/http/codex-oauth-slots.ts:87` |
| `POST /api/comb/review-batches` | protected | `task.create.own` | `src/http/comb.ts:96` |
| `POST /api/keys/report-usage` | protected | explicit ungated | `src/http/api-keys.ts:96` |
| `POST /api/keys/report-rate-limit` | protected | explicit ungated | `src/http/api-keys.ts:129` |
| `POST /api/keys/report-validation` | protected | explicit ungated | `src/http/api-keys.ts:161` |
| `POST /api/keys/report-auth-failure` | protected | explicit ungated | `src/http/api-keys.ts:196` |
| `POST /api/keys/report-rate-limit-windows` | protected | explicit ungated | `src/http/api-keys.ts:357` |
| `POST /api/keys/report-seat-mismatch` | protected | explicit ungated | `src/http/api-keys.ts:384` |
| `GET /api/keys/available` | protected | no verb declared | `src/http/api-keys.ts:389` |
| `GET /api/keys/status` | protected | no verb declared | `src/http/api-keys.ts:556` |
| `GET /api/keys/window-usage` | protected | no verb declared | `src/http/api-keys.ts:577` |
| `GET /api/keys/costs` | protected | no verb declared | `src/http/api-keys.ts:619` |
| `PATCH /api/keys/name` | protected | explicit ungated | `src/http/api-keys.ts:667` |
| `POST /api/keys/clear-rate-limit` | protected | explicit ungated | `src/http/api-keys.ts:707` |
| `GET /api/keys/plans` | protected | no verb declared | `src/http/api-keys.ts:710` |
| `PATCH /api/keys/plan` | protected | explicit ungated | `src/http/api-keys.ts:763` |
| `GET /api/config/pool-keys` | protected | no verb declared | `src/http/pool-keys.ts:66` |
| `POST /api/config/pool-keys` | protected | `config.write.any` | `src/http/pool-keys.ts:85` |
| `DELETE /api/config/pool-keys` | protected | `config.delete.any` | `src/http/pool-keys.ts:118` |
| `POST /api/tasks/{id}/context` | protected | explicit ungated | `src/http/context.ts:70` |
| `GET /api/tasks/{id}/context` | protected | no verb declared | `src/http/context.ts:76` |
| `GET /api/design-system` | protected | no verb declared | `src/http/design-system.ts:23` |
| `PUT /api/design-system` | protected | `design-system.write` | `src/http/design-system.ts:43` |
| `GET /api/link-preview` | protected | no verb declared | `src/http/link-preview.ts:16` |
| `POST /api/events` | protected | explicit ungated | `src/http/events.ts:52` |
| `GET /api/events` | protected | no verb declared | `src/http/events.ts:76` |
| `POST /api/events/batch` | protected | explicit ungated | `src/http/events.ts:73` |
| `GET /api/events/counts` | protected | no verb declared | `src/http/events.ts:125` |
| `POST /api/extensions/install` | protected | `extension.write` | `src/http/extensions.ts:124` |
| `GET /api/extensions/catalog` | protected | no verb declared | `src/http/extensions.ts:141` |
| `GET /api/extensions` | protected | no verb declared | `src/http/extensions.ts:156` |
| `GET /api/extensions/type-defs` | protected | no verb declared | `src/http/extensions.ts:171` |
| `GET /api/extensions/{id}` | protected | no verb declared | `src/http/extensions.ts:186` |
| `PATCH /api/extensions/{id}` | protected | `extension.write` | `src/http/extensions.ts:265` |
| `DELETE /api/extensions/{id}` | protected | `extension.write` | `src/http/extensions.ts:293` |
| `GET /api/extensions/{id}/versions` | protected | no verb declared | `src/http/extensions.ts:207` |
| `GET /api/extensions/{id}/runs` | protected | no verb declared | `src/http/extensions.ts:224` |
| `POST /api/extensions/{id}/enable` | protected | `extension.activate` | `src/http/extensions.ts:316` |
| `POST /api/extensions/{id}/disable` | protected | `extension.activate` | `src/http/extensions.ts:334` |
| `POST /api/extensions/{id}/activate-version` | protected | `extension.activate` | `src/http/extensions.ts:357` |
| `GET /api/favorites` | protected | no verb declared | `src/http/favorites.ts:10` |
| `PUT /api/favorites` | protected | `favorite.write.own` | `src/http/favorites.ts:38` |
| `GET /api/checklist` | protected | no verb declared | `src/http/checklist.ts:16` |
| `POST /api/checklist/items` | protected | `checklist.write.own` | `src/http/checklist.ts:36` |
| `PATCH /api/checklist/items/{id}` | protected | `checklist.write.own` | `src/http/checklist.ts:70` |
| `GET /api/fs/me` | protected | no verb declared | `src/http/fs.ts:75` |
| `POST /api/fs/keys` | protected | `fs.join.own` | `src/http/fs.ts:98` |
| `POST /api/fs/continue` | protected | `fs.join.own` | `src/http/fs.ts:131` |
| `GET /api/fs/capabilities` | protected | no verb declared | `src/http/fs.ts:268` |
| `POST /api/fs/agent-credentials` | protected | explicit ungated | `src/http/fs.ts:298` |
| `POST /api/fs/members/invite` | protected | `fs.join.own` | `src/http/fs.ts:329` |
| `GET /api/fs/tasks/{taskId}/files` | protected | no verb declared | `src/http/fs.ts:332` |
| `POST /api/fs/tasks/{taskId}/files` | protected | `task.fs.mutate` | `src/http/fs.ts:368` |
| `GET /api/fs/tasks/{taskId}/files/{attachmentId}` | protected | no verb declared | `src/http/fs.ts:371` |
| `DELETE /api/fs/tasks/{taskId}/files/{attachmentId}` | protected | `task.fs.mutate` | `src/http/fs.ts:433` |
| `GET /api/fs/tasks/{taskId}/files/{attachmentId}/raw` | protected | no verb declared | `src/http/fs.ts:385` |
| `GET /api/fs/tasks/{taskId}/files/{attachmentId}/signed-url` | protected | no verb declared | `src/http/fs.ts:403` |
| `POST /api/github/installation-token` | protected | explicit ungated | `src/http/github-token.ts:45` |
| `POST /api/heartbeat/sweep` | protected | `heartbeat.trigger` | `src/http/heartbeat.ts:28` |
| `POST /api/heartbeat/checklist` | protected | `heartbeat.trigger` | `src/http/heartbeat.ts:45` |
| `GET /api/inbox-state` | protected | no verb declared | `src/http/inbox-state.ts:14` |
| `PATCH /api/inbox-state` | protected | `favorite.write.own` | `src/http/inbox-state.ts:69` |
| `PATCH /api/inbox-state/bulk` | protected | `favorite.write.own` | `src/http/inbox-state.ts:92` |
| `POST /api/integrations/claude-managed/test` | protected | explicit ungated | `src/http/integrations.ts:92` |
| `GET /api/integrations/mcp-user/config` | protected | no verb declared | `src/http/integrations.ts:98` |
| `GET /api/integrations/slack/manifest` | protected | no verb declared | `src/http/integrations.ts:113` |
| `GET /api/integrations/slack/app-icon` | protected | no verb declared | `src/http/integrations.ts:125` |
| `GET /api/integrations/chat/status` | protected | no verb declared | `src/http/integrations.ts:139` |
| `POST /api/integrations/chat/telegram/register-webhook` | protected | `integration.chat.manage` | `src/http/integrations.ts:169` |
| `GET /api/kv/{key}` | protected | no verb declared | `src/http/kv.ts:130` |
| `PUT /api/kv/{key}` | protected | `kv.write.any` | `src/http/kv.ts:150` |
| `DELETE /api/kv/{key}` | protected | `kv.write.any` | `src/http/kv.ts:166` |
| `POST /api/kv/{key}/incr` | protected | `kv.write.any` | `src/http/kv.ts:178` |
| `GET /api/kv` | protected | no verb declared | `src/http/kv.ts:181` |
| `GET /api/kv/_/{namespace}/{key}` | protected | no verb declared | `src/http/kv.ts:192` |
| `PUT /api/kv/_/{namespace}/{key}` | protected | `kv.write.any` | `src/http/kv.ts:212` |
| `DELETE /api/kv/_/{namespace}/{key}` | protected | `kv.write.any` | `src/http/kv.ts:227` |
| `POST /api/kv/_/{namespace}/{key}/incr` | protected | `kv.write.any` | `src/http/kv.ts:239` |
| `GET /api/kv/_/{namespace}` | protected | no verb declared | `src/http/kv.ts:242` |
| `POST /api/memory/index` | protected | `memory.write.consolidated` | `src/http/memory.ts:87` |
| `POST /api/memory/search` | protected | explicit ungated | `src/http/memory.ts:164` |
| `POST /api/memory/edit` | protected | `memory.edit.any` | `src/http/memory.ts:185` |
| `POST /api/memory/re-embed` | protected | `memory.reembed` | `src/http/memory.ts:213` |
| `POST /api/memory/list` | protected | explicit ungated | `src/http/memory.ts:268` |
| `GET /api/memory/keys` | protected | no verb declared | `src/http/memory.ts:330` |
| `GET /api/memory/chunks` | protected | no verb declared | `src/http/memory.ts:389` |
| `GET /api/memory/health` | protected | no verb declared | `src/http/memory.ts:472` |
| `GET /api/memory/usefulness` | protected | no verb declared | `src/http/memory.ts:531` |
| `DELETE /api/memory/{id}` | protected | `memory.delete.any` | `src/http/memory.ts:569` |
| `GET /api/memory/{id}` | protected | no verb declared | `src/http/memory.ts:620` |
| `POST /api/memory/rate` | protected | explicit ungated | `src/http/memory.ts:723` |
| `GET /api/memory/retrievals` | protected | no verb declared | `src/http/memory.ts:739` |
| `GET /api/memory/edges` | protected | no verb declared | `src/http/memory.ts:777` |
| `POST /api/metrics/definitions` | protected | explicit ungated | `src/http/metrics.ts:280` |
| `GET /api/metrics/definitions` | protected | no verb declared | `src/http/metrics.ts:286` |
| `GET /api/metrics/definitions/{id}` | protected | no verb declared | `src/http/metrics.ts:311` |
| `PUT /api/metrics/definitions/{id}` | protected | explicit ungated | `src/http/metrics.ts:336` |
| `DELETE /api/metrics/definitions/{id}` | protected | explicit ungated | `src/http/metrics.ts:353` |
| `POST /api/metrics/definitions/{id}/run` | protected | explicit ungated | `src/http/metrics.ts:398` |
| `GET /api/metrics/definitions/{id}/versions` | protected | no verb declared | `src/http/metrics.ts:404` |
| `GET /api/metrics/definitions/{id}/versions/{version}` | protected | no verb declared | `src/http/metrics.ts:420` |
| `GET /api/metrics/schema` | protected | no verb declared | `src/http/metrics.ts:440` |
| `GET /api/model-groups` | protected | no verb declared | `src/http/model-groups.ts:34` |
| `POST /api/model-groups` | protected | `models.groups.write` | `src/http/model-groups.ts:67` |
| `GET /api/model-groups/{name}` | protected | no verb declared | `src/http/model-groups.ts:46` |
| `PATCH /api/model-groups/{name}` | protected | `models.groups.write` | `src/http/model-groups.ts:89` |
| `DELETE /api/model-groups/{name}` | protected | `models.groups.write` | `src/http/model-groups.ts:127` |
| `PUT /api/model-groups/{name}/members` | protected | `models.groups.write` | `src/http/model-groups.ts:108` |
| `GET /api/model-profiles` | protected | no verb declared | `src/http/model-profiles.ts:43` |
| `POST /api/model-profiles` | protected | `models.profiles.write` | `src/http/model-profiles.ts:81` |
| `GET /api/model-profiles/{name}` | protected | no verb declared | `src/http/model-profiles.ts:60` |
| `PATCH /api/model-profiles/{name}` | protected | `models.profiles.write` | `src/http/model-profiles.ts:108` |
| `DELETE /api/model-profiles/{name}` | protected | `models.profiles.write` | `src/http/model-profiles.ts:134` |
| `GET /api/models-catalog` | protected | no verb declared | `src/http/models-catalog.ts:114` |
| `GET /api/models-catalog/tiers` | protected | no verb declared | `src/http/models-catalog.ts:145` |
| `POST /api/models-catalog/refresh` | protected | `models.catalog.write` | `src/http/models-catalog.ts:169` |
| `PUT /api/models-catalog/overlay` | protected | `models.catalog.write` | `src/http/models-catalog.ts:185` |
| `DELETE /api/models-catalog/overlay` | protected | `models.catalog.write` | `src/http/models-catalog.ts:199` |
| `GET /api/models-catalog/harness-support` | protected | no verb declared | `src/http/models-catalog.ts:216` |
| `PUT /api/models-catalog/harness-support` | protected | `models.harness-support.write` | `src/http/models-catalog.ts:241` |
| `POST /api/objects/agent-fs-webhook/{id}` | separate/public | explicit ungated | `src/http/object-webhooks.ts:19` |
| `GET /api/objects/{id}` | protected | `objects.read` | `src/http/objects.ts:71` |
| `PUT /api/objects/{id}/content` | protected | `objects.write` | `src/http/objects.ts:99` |
| `POST /api/objects/{id}/sheet-ops` | protected | `objects.write` | `src/http/objects.ts:124` |
| `POST /api/oauth/refresh-locks/{key}` | protected | explicit ungated | `src/http/oauth-locks.ts:62` |
| `DELETE /api/oauth/refresh-locks/{key}` | protected | explicit ungated | `src/http/oauth-locks.ts:80` |
| `GET /api/mcp-oauth/{mcpServerId}/metadata` | protected | no verb declared | `src/http/mcp-oauth.ts:277` |
| `GET /api/mcp-oauth/{mcpServerId}/status` | protected | no verb declared | `src/http/mcp-oauth.ts:299` |
| `GET /api/mcp-oauth/{mcpServerId}/authorize` | protected | `mcp-oauth.authorize.any` | `src/http/mcp-oauth.ts:330` |
| `GET /api/mcp-oauth/{mcpServerId}/authorize-url` | protected | `mcp-oauth.authorize.any` | `src/http/mcp-oauth.ts:352` |
| `GET /api/mcp-oauth/callback` | separate/public | no verb declared | `src/http/mcp-oauth.ts:360` |
| `POST /api/mcp-oauth/{mcpServerId}/refresh` | protected | `mcp-oauth.manage` | `src/http/mcp-oauth.ts:387` |
| `DELETE /api/mcp-oauth/{mcpServerId}` | protected | `mcp-oauth.manage` | `src/http/mcp-oauth.ts:410` |
| `POST /api/mcp-oauth/{mcpServerId}/manual-client` | protected | `mcp-oauth.manage` | `src/http/mcp-oauth.ts:426` |
| `GET /api/oauth/callback` | separate/public | no verb declared | `src/http/oauth-callback.ts:31` |
| `GET /api/oauth/redirect-uri` | protected | no verb declared | `src/http/oauth-callback.ts:57` |
| `GET /api/oauth/{provider}/callback` | separate/public | no verb declared | `src/http/oauth-generic.ts:15` |
| `GET /status` | protected | no verb declared | `src/http/status.ts:867` |
| `POST /status/test-connection` | protected | explicit ungated | `src/http/status.ts:897` |
| `GET /api/onboarding` | protected | no verb declared | `src/http/onboarding.ts:153` |
| `PUT /api/onboarding` | protected | `config.write.any` | `src/http/onboarding.ts:170` |
| `POST /api/onboarding/memory` | protected | `config.write.any` | `src/http/onboarding.ts:185` |
| `GET /@swarm/api/{path}` | separate/public | no verb declared | `src/http/page-proxy.ts:40` |
| `POST /@swarm/api/{path}` | separate/public | explicit ungated | `src/http/page-proxy.ts:74` |
| `PUT /@swarm/api/{path}` | separate/public | explicit ungated | `src/http/page-proxy.ts:95` |
| `DELETE /@swarm/api/{path}` | separate/public | explicit ungated | `src/http/page-proxy.ts:116` |
| `PATCH /@swarm/api/{path}` | separate/public | explicit ungated | `src/http/page-proxy.ts:137` |
| `GET /agentfs/{path}` | separate/public | no verb declared | `src/http/agentfs-proxy.ts:104` |
| `POST /agentfs/{path}` | separate/public | explicit ungated | `src/http/agentfs-proxy.ts:104` |
| `PUT /agentfs/{path}` | separate/public | explicit ungated | `src/http/agentfs-proxy.ts:104` |
| `DELETE /agentfs/{path}` | separate/public | explicit ungated | `src/http/agentfs-proxy.ts:104` |
| `PATCH /agentfs/{path}` | separate/public | explicit ungated | `src/http/agentfs-proxy.ts:104` |
| `GET /share/{path}` | separate/public | no verb declared | `src/http/agentfs-proxy.ts:124` |
| `GET /site/{path}` | separate/public | no verb declared | `src/http/agentfs-proxy.ts:124` |
| `GET /api/tasks` | protected | no verb declared | `src/http/tasks.ts:286` |
| `POST /api/tasks` | protected | `task.create.own` | `src/http/tasks.ts:372` |
| `POST /api/tasks/{id}/promote-draft` | protected | `task.action.own` | `src/http/tasks.ts:490` |
| `PUT /api/tasks/{id}/session` | protected | explicit ungated | `src/http/tasks.ts:532` |
| `POST /api/tasks/{id}/cancel` | protected | `task.cancel.own` | `src/http/tasks.ts:543` |
| `POST /api/tasks/{id}/steer` | protected | `task.steer.own` | `src/http/tasks.ts:576` |
| `GET /api/tasks/{id}/steering-messages` | protected | no verb declared | `src/http/tasks.ts:591` |
| `GET /api/steering-messages` | protected | no verb declared | `src/http/tasks.ts:605` |
| `POST /api/steering-messages/{id}/delivered` | protected | explicit ungated | `src/http/tasks.ts:630` |
| `POST /api/steering-messages/{id}/handled` | protected | explicit ungated | `src/http/tasks.ts:657` |
| `POST /api/steering-messages/{id}/undeliverable` | protected | explicit ungated | `src/http/tasks.ts:682` |
| `GET /api/tasks/{id}` | protected | no verb declared | `src/http/tasks.ts:698` |
| `GET /api/tasks/{id}/lineage` | protected | no verb declared | `src/http/tasks.ts:719` |
| `POST /api/tasks/{id}/progress` | protected | `task.progress.write` | `src/http/tasks.ts:753` |
| `POST /api/tasks/{id}/finish` | protected | explicit ungated | `src/http/tasks.ts:795` |
| `GET /api/paused-tasks` | protected | no verb declared | `src/http/tasks.ts:801` |
| `POST /api/tasks/{id}/pause` | protected | `task.action.own` | `src/http/tasks.ts:834` |
| `POST /api/tasks/{id}/resume` | protected | `task.action.own` | `src/http/tasks.ts:851` |
| `POST /api/tasks/{id}/ui-actions/{actionId}` | protected | `task.action.own` | `src/http/tasks.ts:868` |
| `POST /api/tasks/{id}/supersede` | protected | explicit ungated | `src/http/tasks.ts:926` |
| `PATCH /api/tasks/{id}/vcs` | protected | explicit ungated | `src/http/tasks.ts:952` |
| `PATCH /api/tasks/{id}/title` | protected | `task.action.own` | `src/http/tasks.ts:976` |
| `PATCH /api/tasks/{id}/tags` | protected | `task.action.own` | `src/http/tasks.ts:1016` |
| `POST /api/pages` | protected | explicit ungated | `src/http/pages.ts:183` |
| `GET /api/pages` | protected | no verb declared | `src/http/pages.ts:380` |
| `GET /api/pages/{id}` | protected | no verb declared | `src/http/pages.ts:189` |
| `PUT /api/pages/{id}` | protected | explicit ungated | `src/http/pages.ts:300` |
| `DELETE /api/pages/{id}` | protected | `page.delete.any` | `src/http/pages.ts:377` |
| `GET /api/pages/resolve` | protected | no verb declared | `src/http/pages.ts:202` |
| `POST /api/pages/{id}/launch` | protected | `page.launch` | `src/http/pages.ts:240` |
| `POST /api/pages/{id}/feedback` | protected | explicit ungated | `src/http/pages.ts:358` |
| `GET /api/pages/actions` | protected | no verb declared | `src/http/pages.ts:423` |
| `GET /api/pages/{id}/versions` | protected | no verb declared | `src/http/pages.ts:478` |
| `GET /api/pages/{id}/versions/{version}` | protected | no verb declared | `src/http/pages.ts:494` |
| `GET /p/{id}` | separate/public | no verb declared | `src/http/pages-public.ts:74` |
| `GET /p/{id}.json` | separate/public | no verb declared | `src/http/pages-public.ts:95` |
| `GET /api/prompt-templates/resolved` | protected | no verb declared | `src/http/prompt-templates.ts:79` |
| `GET /api/prompt-templates/events` | protected | no verb declared | `src/http/prompt-templates.ts:104` |
| `POST /api/prompt-templates/preview` | protected | explicit ungated | `src/http/prompt-templates.ts:138` |
| `POST /api/prompt-templates/render` | protected | explicit ungated | `src/http/prompt-templates.ts:158` |
| `POST /api/prompt-templates/{id}/checkout` | protected | `prompt-template.write` | `src/http/prompt-templates.ts:178` |
| `POST /api/prompt-templates/{id}/reset` | protected | `prompt-template.write` | `src/http/prompt-templates.ts:196` |
| `GET /api/prompt-templates/{id}` | protected | no verb declared | `src/http/prompt-templates.ts:199` |
| `DELETE /api/prompt-templates/{id}` | protected | `prompt-template.write` | `src/http/prompt-templates.ts:235` |
| `GET /api/prompt-templates` | protected | no verb declared | `src/http/prompt-templates.ts:238` |
| `PUT /api/prompt-templates` | protected | `prompt-template.write` | `src/http/prompt-templates.ts:282` |
| `GET /api/poll` | protected | no verb declared | `src/http/poll.ts:192` |
| `POST /api/channel-activity/commit-cursors` | protected | explicit ungated | `src/http/poll.ts:346` |
| `GET /api/pricing` | protected | no verb declared | `src/http/pricing.ts:45` |
| `GET /api/pricing/{provider}/{model}/{tokenClass}` | protected | no verb declared | `src/http/pricing.ts:56` |
| `POST /api/pricing/{provider}/{model}/{tokenClass}` | protected | explicit ungated | `src/http/pricing.ts:100` |
| `GET /api/pricing/{provider}/{model}/{tokenClass}/active` | protected | no verb declared | `src/http/pricing.ts:71` |
| `DELETE /api/pricing/{provider}/{model}/{tokenClass}/{effectiveFrom}` | protected | explicit ungated | `src/http/pricing.ts:120` |
| `GET /api/repos/{id}` | protected | no verb declared | `src/http/repos.ts:20` |
| `PUT /api/repos/{id}` | protected | `repo.merge-policy.write` or `repo.exec-config.write` | `src/http/repos.ts:107` |
| `DELETE /api/repos/{id}` | protected | `repo.delete` | `src/http/repos.ts:121` |
| `GET /api/repos` | protected | no verb declared | `src/http/repos.ts:33` |
| `POST /api/repos` | protected | `repo.merge-policy.write` | `src/http/repos.ts:76` |
| `POST /api/tasks/{id}/request-composition` | protected | explicit ungated | `src/http/request-composition.ts:46` |
| `GET /api/tasks/{id}/request-composition` | protected | no verb declared | `src/http/request-composition.ts:81` |
| `POST /api/realtime/ticket` | protected | `session.presence` or `comb.presence` or `app.use` or `app.read` | `src/http/realtime.ts:21` |
| `GET /@swarm/realtime.js` | separate/public | no verb declared | `src/http/realtime.ts:31` |
| `POST /api/rooms/get` | protected | explicit ungated | `src/http/rooms.ts:48` |
| `GET /api/rooms/get` | protected | explicit ungated | `src/http/rooms.ts:69` |
| `POST /api/rooms/change` | protected | `kv.write.any` | `src/http/rooms.ts:88` |
| `POST /api/rooms/reset` | protected | `kv.write.any` | `src/http/rooms.ts:106` |
| `POST /api/rooms/decode` | separate/public | explicit ungated | `src/http/rooms.ts:130` |
| `POST /api/schedules` | protected | explicit ungated | `src/http/schedules.ts:156` |
| `GET /api/schedules` | protected | no verb declared | `src/http/schedules.ts:183` |
| `POST /api/schedules/{id}/run` | protected | `schedule.run.any` | `src/http/schedules.ts:180` |
| `GET /api/schedules/{id}` | protected | no verb declared | `src/http/schedules.ts:226` |
| `PUT /api/schedules/{id}` | protected | explicit ungated | `src/http/schedules.ts:254` |
| `PATCH /api/schedules/{id}` | protected | explicit ungated | `src/http/schedules.ts:276` |
| `DELETE /api/schedules/{id}` | protected | explicit ungated | `src/http/schedules.ts:293` |
| `GET /api/script-connections` | protected | no verb declared | `src/http/script-connections.ts:466` |
| `POST /api/script-connections` | protected | `script-connection.manage` | `src/http/script-connections.ts:518` |
| `GET /api/script-connections/{id}` | protected | no verb declared | `src/http/script-connections.ts:485` |
| `DELETE /api/script-connections/{id}` | protected | `script-connection.manage` | `src/http/script-connections.ts:579` |
| `POST /api/script-connections/{id}/refresh` | protected | `script-connection.manage` | `src/http/script-connections.ts:538` |
| `POST /api/script-connections/{id}/disable` | protected | `script-connection.manage` | `src/http/script-connections.ts:558` |
| `GET /api/credential-bindings` | protected | no verb declared | `src/http/script-connections.ts:582` |
| `POST /api/credential-bindings` | protected | `script-connection.manage` | `src/http/script-connections.ts:616` |
| `GET /api/oauth-apps` | protected | no verb declared | `src/http/script-connections.ts:619` |
| `POST /api/oauth-apps` | protected | `oauth-app.manage` | `src/http/script-connections.ts:673` |
| `GET /api/oauth-presets` | protected | no verb declared | `src/http/script-connections.ts:634` |
| `POST /api/oauth-apps/discover` | protected | `oauth-app.manage` | `src/http/script-connections.ts:697` |
| `DELETE /api/oauth-apps/{provider}` | protected | `oauth-app.manage` | `src/http/script-connections.ts:716` |
| `POST /api/oauth-apps/{id}/authorize-url` | protected | `oauth-authorization.manage` | `src/http/script-connections.ts:756` |
| `GET /api/oauth-apps/{id}/authorizations` | protected | no verb declared | `src/http/script-connections.ts:759` |
| `DELETE /api/oauth-authorizations/{id}` | protected | `oauth-authorization.manage` | `src/http/script-connections.ts:792` |
| `POST /api/oauth-authorizations/{id}/refresh` | protected | `oauth-authorization.manage` | `src/http/script-connections.ts:817` |
| `GET /api/integrations-catalog` | protected | no verb declared | `src/http/script-connections.ts:820` |
| `GET /api/integrations-catalog/{domain}/surface` | protected | no verb declared | `src/http/script-connections.ts:839` |
| `DELETE /api/oauth-apps/{provider}/tokens` | protected | `oauth-app.manage` | `src/http/script-connections.ts:877` |
| `POST /api/oauth-apps/{provider}/refresh` | protected | `oauth-app.manage` | `src/http/script-connections.ts:902` |
| `POST /api/script-runs` | protected | `script.run.durable` | `src/http/script-runs.ts:198` |
| `GET /api/script-runs` | protected | no verb declared | `src/http/script-runs.ts:201` |
| `GET /api/script-runs/{id}` | protected | no verb declared | `src/http/script-runs.ts:220` |
| `DELETE /api/script-runs/{id}` | protected | `script.run.cancel` | `src/http/script-runs.ts:254` |
| `GET /api/internal/script-runs/{runId}/steps/{stepKey}` | protected | no verb declared | `src/http/script-runs.ts:257` |
| `POST /api/internal/script-runs/{runId}/steps` | protected | explicit ungated | `src/http/script-runs.ts:288` |
| `POST /api/internal/script-runs/{runId}/heartbeat` | protected | explicit ungated | `src/http/script-runs.ts:307` |
| `POST /api/internal/script-runs/{runId}/status` | protected | explicit ungated | `src/http/script-runs.ts:327` |
| `POST /api/internal/raw-llm` | protected | explicit ungated | `src/http/script-runs.ts:345` |
| `POST /api/internal/script-runs/{runId}/agent-task` | protected | explicit ungated | `src/http/script-runs.ts:378` |
| `POST /api/script-connections/{id}/mcp-call` | protected | `script-connection.invoke` | `src/http/script-connection-proxy.ts:42` |
| `POST /api/script-connections/{id}/sql-query` | protected | `script-connection.invoke` | `src/http/script-connection-proxy.ts:73` |
| `POST /api/session-logs` | protected | explicit ungated | `src/http/session-data.ts:159` |
| `GET /api/tasks/{taskId}/session-logs` | protected | no verb declared | `src/http/session-data.ts:162` |
| `POST /api/session-costs` | protected | explicit ungated | `src/http/session-data.ts:263` |
| `GET /api/session-costs` | protected | no verb declared | `src/http/session-data.ts:315` |
| `GET /api/session-costs/summary` | protected | no verb declared | `src/http/session-data.ts:266` |
| `GET /api/attribution/by-person` | protected | no verb declared | `src/http/session-data.ts:286` |
| `GET /api/session-costs/dashboard` | protected | no verb declared | `src/http/session-data.ts:304` |
| `GET /api/savings/jobs` | protected | no verb declared | `src/http/savings.ts:316` |
| `GET /api/savings/daily` | protected | no verb declared | `src/http/savings.ts:345` |
| `GET /api/savings/summary` | protected | no verb declared | `src/http/savings.ts:367` |
| `GET /api/savings/calibration` | protected | no verb declared | `src/http/savings-calibration.ts:97` |
| `POST /api/savings/calibration` | protected | explicit ungated | `src/http/savings-calibration.ts:164` |
| `POST /api/sessions/tokens` | protected | explicit ungated | `src/http/sessions.ts:268` |
| `DELETE /api/sessions/tokens/{tokenId}` | protected | explicit ungated | `src/http/sessions.ts:289` |
| `POST /api/agents/{id}/token` | protected | `agent.token.manage` | `src/http/sessions.ts:336` |
| `DELETE /api/agents/{id}/token` | protected | `agent.token.manage` | `src/http/sessions.ts:381` |
| `POST /api/agents/{id}/token/rotate` | protected | `agent.token.manage` | `src/http/sessions.ts:361` |
| `GET /api/sessions` | protected | no verb declared | `src/http/sessions.ts:566` |
| `GET /api/session-tree` | protected | no verb declared | `src/http/sessions.ts:654` |
| `POST /api/session-triage` | protected | `favorite.write.own` | `src/http/sessions.ts:712` |
| `POST /api/session-moves` | protected | `task.fs.mutate` | `src/http/sessions.ts:746` |
| `POST /api/session-moves/prefix` | protected | `task.fs.mutate` | `src/http/sessions.ts:764` |
| `GET /api/sessions/{rootTaskId}` | protected | no verb declared | `src/http/sessions.ts:859` |
| `GET /api/sessions/{rootTaskId}/shares` | protected | no verb declared | `src/http/sessions.ts:892` |
| `PUT /api/sessions/{rootTaskId}/shares` | protected | `session.share` | `src/http/sessions.ts:931` |
| `GET /api/skills` | protected | no verb declared | `src/http/skills.ts:257` |
| `POST /api/skills` | protected | `skill.create.swarm` | `src/http/skills.ts:416` |
| `GET /api/skills/usage` | protected | no verb declared | `src/http/skills.ts:280` |
| `GET /api/skills/{id}/usage` | protected | no verb declared | `src/http/skills.ts:295` |
| `GET /api/skills/{id}` | protected | no verb declared | `src/http/skills.ts:312` |
| `PUT /api/skills/{id}` | protected | `skill.update.any` | `src/http/skills.ts:437` |
| `DELETE /api/skills/{id}` | protected | `skill.delete.any` | `src/http/skills.ts:454` |
| `GET /api/skills/{id}/files` | protected | no verb declared | `src/http/skills.ts:326` |
| `POST /api/skills/{id}/files` | protected | `skill.update.any` | `src/http/skills.ts:348` |
| `GET /api/skills/{id}/files/{path}` | protected | no verb declared | `src/http/skills.ts:360` |
| `PUT /api/skills/{id}/files/{path}` | protected | `skill.update.any` | `src/http/skills.ts:383` |
| `DELETE /api/skills/{id}/files/{path}` | protected | `skill.update.any` | `src/http/skills.ts:401` |
| `POST /api/skills/{id}/install` | protected | `skill.install.any` | `src/http/skills.ts:470` |
| `DELETE /api/skills/{id}/install/{agentId}` | protected | `skill.uninstall.any` | `src/http/skills.ts:488` |
| `POST /api/skills/install-remote` | protected | `skill.install.global` | `src/http/skills.ts:502` |
| `POST /api/skills/sync-remote` | protected | `skill.update.any` | `src/http/skills.ts:522` |
| `POST /api/skills/sync-filesystem` | protected | explicit ungated | `src/http/skills.ts:539` |
| `GET /api/agents/{id}/skills` | protected | no verb declared | `src/http/skills.ts:545` |
| `GET /api/agents/{id}/skills/signature` | protected | no verb declared | `src/http/skills.ts:558` |
| `GET /api/agents/{id}/skills/bundle` | protected | no verb declared | `src/http/skills.ts:573` |
| `POST /api/integrations/slack/events` | separate/public | explicit ungated | `src/http/slack-events.ts:15` |
| `GET /api/slack/inbound/diagnostics` | protected | no verb declared | `src/http/slack-inbound.ts:66` |
| `POST /api/scripts/upsert` | protected | `script.global.write` | `src/http/scripts.ts:310` |
| `POST /api/scripts/run` | protected | `script.run` | `src/http/scripts.ts:338` |
| `POST /api/scripts/search` | protected | `script.search` | `src/http/scripts.ts:354` |
| `DELETE /api/scripts/{name}` | protected | `script.global.delete` | `src/http/scripts.ts:372` |
| `GET /api/scripts/{name}/types` | protected | no verb declared | `src/http/scripts.ts:375` |
| `GET /api/scripts` | protected | no verb declared | `src/http/scripts.ts:396` |
| `GET /api/scripts/type-defs` | protected | no verb declared | `src/http/scripts.ts:418` |
| `GET /api/scripts/{id}` | protected | no verb declared | `src/http/scripts.ts:435` |
| `GET /api/scripts/{id}/versions` | protected | no verb declared | `src/http/scripts.ts:450` |
| `POST /api/scripts/{id}/apis` | protected | `script.api.create` | `src/http/scripts.ts:514` |
| `GET /api/scripts/{id}/apis` | protected | no verb declared | `src/http/scripts.ts:517` |
| `GET /api/scripts/{id}/apis/{endpointId}/secret` | protected | `script.api.read.secrets` | `src/http/scripts.ts:549` |
| `PATCH /api/scripts/{id}/apis/{endpointId}` | protected | `script.api.update` | `src/http/scripts.ts:575` |
| `DELETE /api/scripts/{id}/apis/{endpointId}` | protected | `script.api.delete` | `src/http/scripts.ts:609` |
| `POST /api/scripts/{id}/apis/{endpointId}/rotate` | protected | `script.api.rotate` | `src/http/scripts.ts:594` |
| `GET /api/mcp-servers` | protected | no verb declared | `src/http/mcp-servers.ts:52` |
| `POST /api/mcp-servers` | protected | `mcp-server.create.swarm` | `src/http/mcp-servers.ts:124` |
| `GET /api/mcp-servers/{id}` | protected | no verb declared | `src/http/mcp-servers.ts:82` |
| `PUT /api/mcp-servers/{id}` | protected | `mcp-server.update.any` | `src/http/mcp-servers.ts:140` |
| `DELETE /api/mcp-servers/{id}` | protected | `mcp-server.delete.any` | `src/http/mcp-servers.ts:161` |
| `POST /api/mcp-servers/{id}/install` | protected | `mcp-server.install.any` | `src/http/mcp-servers.ts:182` |
| `DELETE /api/mcp-servers/{id}/install/{agentId}` | protected | `mcp-server.uninstall.any` | `src/http/mcp-servers.ts:199` |
| `GET /api/agents/{id}/mcp-servers` | protected | no verb declared | `src/http/mcp-servers.ts:202` |
| `GET /api/logs` | protected | no verb declared | `src/http/stats.ts:131` |
| `GET /api/stats` | protected | no verb declared | `src/http/stats.ts:146` |
| `GET /api/metrics` | protected | no verb declared | `src/http/stats.ts:157` |
| `GET /api/scheduled-tasks` | protected | no verb declared | `src/http/stats.ts:170` |
| `GET /api/concurrent-context` | protected | no verb declared | `src/http/stats.ts:203` |
| `GET /api/task-templates` | protected | no verb declared | `src/http/task-templates.ts:9` |
| `POST /api/telemetry/ui-event` | protected | `favorite.write.own` | `src/http/telemetry-ui.ts:35` |
| `POST /api/telemetry/enable` | protected | `config.write.any` | `src/http/telemetry-ui.ts:56` |
| `POST /api/tool-hooks` | protected | explicit ungated | `src/http/tool-hooks.ts:56` |
| `GET /api/tool-hooks/status` | protected | no verb declared | `src/http/tool-hooks.ts:67` |
| `GET /api/trackers/jira/authorize` | protected | `oauth-authorization.manage` | `src/http/trackers/jira.ts:101` |
| `GET /api/trackers/jira/callback` | separate/public | no verb declared | `src/http/trackers/jira.ts:114` |
| `GET /api/trackers/jira/status` | protected | no verb declared | `src/http/trackers/jira.ts:136` |
| `POST /api/trackers/jira/refresh` | protected | `oauth-authorization.manage` | `src/http/trackers/jira.ts:165` |
| `POST /api/trackers/jira/webhook/{token}` | separate/public | explicit ungated | `src/http/trackers/jira.ts:183` |
| `POST /api/trackers/jira/webhook-register` | protected | `oauth-authorization.manage` | `src/http/trackers/jira.ts:198` |
| `DELETE /api/trackers/jira/webhook/{id}` | protected | `oauth-authorization.manage` | `src/http/trackers/jira.ts:217` |
| `DELETE /api/trackers/jira/disconnect` | protected | `oauth-authorization.manage` | `src/http/trackers/jira.ts:235` |
| `GET /api/trackers/linear/authorize` | protected | `oauth-authorization.manage` | `src/http/trackers/linear.ts:62` |
| `GET /api/trackers/linear/callback` | separate/public | no verb declared | `src/http/trackers/linear.ts:75` |
| `GET /api/trackers/linear/status` | protected | no verb declared | `src/http/trackers/linear.ts:97` |
| `POST /api/trackers/linear/refresh` | protected | `oauth-authorization.manage` | `src/http/trackers/linear.ts:125` |
| `POST /api/trackers/linear/webhook` | separate/public | explicit ungated | `src/http/trackers/linear.ts:142` |
| `DELETE /api/trackers/linear/disconnect` | protected | `oauth-authorization.manage` | `src/http/trackers/linear.ts:156` |
| `GET /api/improvements` | protected | no verb declared | `src/http/improvements.ts:59` |
| `POST /api/improvements` | protected | `improvement.submit` | `src/http/improvements.ts:104` |
| `POST /api/improvements/{id}/approve` | protected | `improvement.approve` | `src/http/improvements.ts:128` |
| `POST /api/improvements/{id}/discard` | protected | `improvement.submit` | `src/http/improvements.ts:150` |
| `GET /api/fleet-benchmark` | protected | no verb declared | `src/http/fleet-benchmark.ts:74` |
| `GET /api/rbac/roles` | protected | no verb declared | `src/http/user-roles.ts:67` |
| `POST /api/rbac/roles` | protected | `user.role.manage` | `src/http/user-roles.ts:121` |
| `PATCH /api/rbac/roles/{id}` | protected | `user.role.manage` | `src/http/user-roles.ts:151` |
| `DELETE /api/rbac/roles/{id}` | protected | `user.role.manage` | `src/http/user-roles.ts:169` |
| `GET /api/users/{id}/roles` | protected | no verb declared | `src/http/user-roles.ts:172` |
| `PUT /api/users/{id}/roles` | protected | `user.role.manage` | `src/http/user-roles.ts:217` |
| `GET /api/whoami` | protected | no verb declared | `src/http/users.ts:225` |
| `GET /api/users` | protected | no verb declared | `src/http/users.ts:263` |
| `POST /api/users` | protected | explicit ungated | `src/http/users.ts:325` |
| `GET /api/users/unmapped` | protected | no verb declared | `src/http/users.ts:328` |
| `POST /api/users/unmapped/{kind}/{externalId}/resolve` | protected | explicit ungated | `src/http/users.ts:381` |
| `POST /api/users/unmapped/dismiss` | protected | explicit ungated | `src/http/users.ts:406` |
| `POST /api/users/unmapped/restore` | protected | explicit ungated | `src/http/users.ts:425` |
| `GET /api/users/{id}` | protected | no verb declared | `src/http/users.ts:428` |
| `PATCH /api/users/{id}` | protected | explicit ungated | `src/http/users.ts:499` |
| `POST /api/users/{id}/mcp-tokens` | protected | explicit ungated | `src/http/users.ts:531` |
| `DELETE /api/users/{id}/mcp-tokens/{tokenId}` | protected | explicit ungated | `src/http/users.ts:553` |
| `POST /api/users/{id}/connector-codes` | protected | explicit ungated | `src/http/users.ts:586` |
| `POST /api/connector/exchange` | separate/public | explicit ungated | `src/http/users.ts:614` |
| `POST /api/invites` | protected | `user.role.manage` | `src/http/users.ts:653` |
| `GET /invite/{code}` | separate/public | no verb declared | `src/http/users.ts:656` |
| `POST /api/invites/exchange` | separate/public | explicit ungated | `src/http/users.ts:693` |
| `GET /api/connector/discovery` | separate/public | no verb declared | `src/http/users.ts:696` |
| `POST /api/users/{id}/merge` | protected | explicit ungated | `src/http/users.ts:745` |
| `GET /api/users/merge-jobs` | protected | no verb declared | `src/http/users.ts:748` |
| `GET /api/users/merge-jobs/{jobId}` | protected | no verb declared | `src/http/users.ts:768` |
| `GET /api/users/{id}/events` | protected | no verb declared | `src/http/users.ts:786` |
| `POST /api/users/{id}/identities` | protected | explicit ungated | `src/http/users.ts:831` |
| `DELETE /api/users/{id}/identities/{kind}/{externalId}` | protected | explicit ungated | `src/http/users.ts:850` |
| `POST /api/github/webhook` | separate/public | explicit ungated | `src/http/webhooks.ts:212` |
| `POST /api/gitlab/webhook` | separate/public | explicit ungated | `src/http/webhooks.ts:229` |
| `POST /api/azure-devops/webhook` | separate/public | explicit ungated | `src/http/webhooks.ts:241` |
| `POST /api/bitbucket/webhook` | separate/public | explicit ungated | `src/http/webhooks.ts:259` |
| `POST /api/agentmail/webhook` | separate/public | explicit ungated | `src/http/webhooks.ts:287` |
| `POST /api/integrations/kapso/webhook` | separate/public | explicit ungated | `src/http/webhooks.ts:311` |
| `POST /api/integrations/chat/{adapter}/webhook` | separate/public | explicit ungated | `src/http/webhooks.ts:324` |
| `POST /api/workflow-runs/{runId}/events` | protected | `workflow.run.event` | `src/http/workflow-events.ts:49` |
| `POST /api/workflow-events` | protected | `workflow.run.event` | `src/http/workflow-events.ts:82` |
| `GET /api/workflows` | protected | no verb declared | `src/http/workflows.ts:144` |
| `POST /api/workflows` | protected | explicit ungated | `src/http/workflows.ts:205` |
| `GET /api/workflows/{id}` | protected | no verb declared | `src/http/workflows.ts:211` |
| `PUT /api/workflows/{id}` | protected | explicit ungated | `src/http/workflows.ts:265` |
| `PATCH /api/workflows/{id}` | protected | explicit ungated | `src/http/workflows.ts:288` |
| `DELETE /api/workflows/{id}` | protected | explicit ungated | `src/http/workflows.ts:328` |
| `PATCH /api/workflows/{id}/nodes/{nodeId}` | protected | explicit ungated | `src/http/workflows.ts:311` |
| `POST /api/workflows/{id}/trigger` | protected | `workflow.trigger` | `src/http/workflows.ts:365` |
| `POST /api/workflows/{id}/trigger/validate` | protected | explicit ungated | `src/http/workflows.ts:383` |
| `GET /api/workflows/{id}/runs` | protected | no verb declared | `src/http/workflows.ts:389` |
| `GET /api/workflow-runs/{id}` | protected | no verb declared | `src/http/workflows.ts:410` |
| `GET /api/workflow-runs/{id}/tree` | protected | no verb declared | `src/http/workflows.ts:444` |
| `POST /api/workflow-runs/{id}/retry` | protected | explicit ungated | `src/http/workflows.ts:473` |
| `POST /api/workflow-runs/{id}/cancel` | protected | explicit ungated | `src/http/workflows.ts:492` |
| `GET /api/executor-types` | protected | no verb declared | `src/http/workflows.ts:498` |
| `GET /api/executor-types/{type}` | protected | no verb declared | `src/http/workflows.ts:512` |
| `POST /api/webhooks/{workflowId}` | separate/public | explicit ungated | `src/http/workflows.ts:558` |
| `GET /api/workflows/{id}/versions` | protected | no verb declared | `src/http/workflows.ts:566` |
| `GET /api/workflows/{id}/versions/{version}` | protected | no verb declared | `src/http/workflows.ts:582` |
| `POST /api/x/script/{endpointId}` | separate/public | explicit ungated | `src/http/x.ts:106` |
| `GET /api/runtime-pools` | protected | no verb declared | `src/http/runtime-pools.ts:43` |
| `POST /api/runtime-pools` | protected | `runtime_pool.write` | `src/http/runtime-pools.ts:79` |
| `GET /api/runtime-pools/{id}` | protected | no verb declared | `src/http/runtime-pools.ts:82` |
| `PATCH /api/runtime-pools/{id}` | protected | `runtime_pool.write` | `src/http/runtime-pools.ts:116` |
| `DELETE /api/runtime-pools/{id}` | protected | `runtime_pool.write` | `src/http/runtime-pools.ts:136` |
| `GET /api/runtime-pools/{id}/runtimes` | protected | no verb declared | `src/http/runtime-pools.ts:139` |
| `POST /api/runtime-pools/{id}/agents` | protected | `runtime_pool.bind` | `src/http/runtime-pools.ts:173` |
| `GET /api/runtime-controllers` | protected | no verb declared | `src/http/runtime-pools.ts:176` |
| `POST /api/runtime-controllers` | protected | `runtime_controller.write` | `src/http/runtime-pools.ts:212` |
| `GET /api/runtime-controllers/{id}` | protected | no verb declared | `src/http/runtime-pools.ts:215` |
| `PATCH /api/runtime-controllers/{id}` | protected | `runtime_controller.write` | `src/http/runtime-pools.ts:249` |
| `DELETE /api/runtime-controllers/{id}` | protected | `runtime_controller.write` | `src/http/runtime-pools.ts:268` |
| `PUT /api/agents/{id}/runtime-pool` | protected | `runtime_pool.bind` | `src/http/runtime-pools.ts:287` |
| `POST /api/runtime-controllers/{id}/token` | protected | `runtime_controller.write` | `src/http/runtime-pools.ts:299` |
| `GET /api/controllers/connect` | protected | no verb declared | `src/http/controllers-connect.ts:27` |

</details>

## Suspected bugs

- **Unverified account-state inconsistency.** REST and user MCP use different predicates for account eligibility during a merge. The normal merge transaction revokes credentials. Static inspection does not establish an unauthorized request. Share the eligibility decision and pin the transition on both transports. See `src/http/auth.ts:72`, `src/http/mcp-user.ts:30`, `T/user-merge-jobs.test.ts:540`.
- **Unverified credential-selection ambiguity.** The script credential helper describes a system fallback. Its interface receives an agent ID without an explicit system-run discriminator. Check the caller contract for a missing execution owner separately from intentional system runs. See `src/be/scripts/run-credential.ts:40,48`, `T/script-api-credential.test.ts:87`.
- **Unverified policy ambiguity for explicit auditor-token revocation.** The mint path has a target-role check. The revoke path checks the actor and token ownership. Existing tests establish the mint restriction. They do not settle whether another grant-all user may revoke the credential. See `src/http/users.ts:1302,1551`, `T/operator-granted-role-wire.test.ts:95`.
- **Misleading refusal text.** The protected verb-less write denial says `operator-only`. Grant-all users also pass this admission check. Handler-specific restrictions can still apply. See `src/rbac/admission.ts:40,58`, `src/http/core.ts:625`.
