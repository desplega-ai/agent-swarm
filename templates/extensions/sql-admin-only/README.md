# sql-admin-only

Blocks `db-query` tool calls made on a task whose creator (`requestedByUserId`) is not an admin. Every other tool call passes untouched.

| Task creator | `db-query` |
|---|---|
| Not set, or the call has no task | Allowed |
| The header's id has no task row (a session with no task) | Allowed |
| Active and unmerged, holds the built-in admin role | Allowed |
| Suspended, invited, merged, missing, or without the built-in admin role | Blocked |
| Set, but the lookup fails or times out | Blocked |

This extension needs no configuration. It allows a task without a creator to call `db-query`.

Outside invites, a new user holds the built-in `admin` role until you set another default (`RBAC_DEFAULT_ROLE`). With the default unchanged, those users pass this check. Before you rely on the extension, set the default role and review who holds `admin`. Version 1.1.0 read the profile text (now Title) instead.

The task comes from the call's `X-Source-Task-Id` header. The lookup gets 60% of `EXTENSION_HANDLER_TIMEOUT_MS` (default 5s), because the dispatcher lets a call through when a hook times out.

Coverage limits:

- Only agent MCP tool calls run `pre.tool.call`. Scripts calling `ctx.swarm.db_query`, extensions, and direct `POST /api/db-query` requests skip the hook.
- A call without an `X-Source-Task-Id` header has no task, so it is allowed.
