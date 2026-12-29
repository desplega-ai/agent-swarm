# Realtime rooms and channels

Rooms provide shared runtime state for pages, agents, scripts, and workflows.
The page body remains a versioned program. Room changes never create page versions.

## Public contract

Read the [pages skill](../templates/skills/pages/content.md#multiplayer-rooms-and-live-channels) for executable browser and script examples.
The [REST reference](https://docs.agent-swarm.dev/docs/api-reference/rooms) describes room operations.

- `swarmSdk.room(name, {schemaVersion})` opens a page room. Names match `[a-zA-Z0-9_-]{1,64}`.
- `state`, `change(fn)`, `apply(operations)`, `on`, `presence`, `reset`, `close`, and `ydoc` expose the room API.
- `change` supports synchronous JSON edits. Numbers use scalar conflict resolution.
- Moving keyed array items deletes and reinserts those items. A concurrent edit to a moved item can be lost.
- `apply` sends `set`, `delete`, `insert`, `increment`, or `text` intents to the live server document.
- `room-get`, `room-change`, `room-reset`, and `room-decode` expose MCP operations.
- Scripts use `ctx.swarm.room.get/change/reset/decode`. The script sandbox never loads Yjs.
- `swarmSdk.channel(name)` supplies transient `publish`, `on('message')`, and `close` operations.

## Identity and authorization

User-token page launches sign `uid` and `name` into the page session.
The API resolves the signed user again during proxy authentication. Inactive users cannot use these sessions.
Operator launches sign `op` and a generated guest name. They keep operator API access and do not inherit the page author's agent ID.
Password unlocks create guest sessions with neither `uid` nor `op`.
Legacy browser SDK memory operations use the page owner's agent scope through verified page execution context.
The server loads this context from the signed session's page record. It preserves the viewer's authentication, permissions, and audit identity.
Guest proxy calls reach only `GET pages/<own id>` (without `passwordHash`) and the page's own KV. Every other route returns 403, and every RBAC verb denies a guest.
Public pages admit anonymous room peers through the dedicated socket path. They do not receive a general API cookie.

Page sockets require a matching `Origin` and host. Authenticated sockets close when the signed page session expires.
Task and runtime tokens identify their bound agent on bearer sockets.
Sockets reject conflicting agent or runtime headers and check token validity every 15 seconds.
Token revocation closes matching sockets after the database commit.
Every page request resolves to `task:page:<pageId>`, regardless of a supplied namespace.
Bearer agents can explicitly join a page room. Other agent namespaces retain the existing own-agent or lead authorization.
User mutations require the configured `kv.write.any` grant when RBAC is enabled.
Generic KV set, increment, and delete operations reject the `_room/` key prefix.

## Storage and lifecycle

The API holds live Yjs documents with garbage collection enabled.
It writes one JSON envelope to `_room/<name>` within the caller's KV namespace:

```json
{"format":"swarm-room-v1","schemaVersion":1,"generation":"uuid","snapshot":"base64"}
```

No materialized JSON copy or update log exists. The stateless decoder returns `schemaVersion`, `generation`, and `state`.
The page details inspector decodes saved snapshots without changing rooms.

A normal flush occurs within one second. A crash can lose updates since the last successful flush.
Browser peers retain their current replica across a connection interruption and resync when they reconnect.
This is best-effort durability. Use ordinary database records for a system of record.

Each complete encoded envelope has a 2 MiB limit, approximately 1.5 MiB before base64 encoding.
Each namespace permits 100 rooms. The process permits 1,000 active rooms.
The API rejects oversized candidates before changing its live document.
The periodic sweep flushes and evicts rooms idle for five minutes without subscribers or presence.
Page deletion removes snapshots and invalidates live rooms. Flushes verify the owner and generation inside their transaction.
Shutdown drains pending snapshots before closing the database.

A schema mismatch preserves readable state and rejects writes.
An explicit reset creates a fresh document and generation. The server rejects updates from previous generations.
Presence uses Yjs awareness state, never the persisted document. The browser throttles presence to one update per 50 milliseconds.

## Transport

`/@swarm/realtime` upgrades the existing HTTP listener. `/@swarm/api/*` cannot proxy upgrades.
`/@swarm/realtime.js` serves the generated browser module from the same origin.
One socket multiplexes page rooms and channels. Public channels cannot select internal bus topics.

Frames use JSON. Clients assign an integer `id` to requests and acknowledge each server `seq` with `{ack: seq}`.
Requests include `op`, `name`, optional `namespace`, and the operation payload.
Room operations are `join`, `leave`, `update`, `change`, `reset`, and `presence`.
Channel operations are `subscribe`, `unsubscribe`, and `publish`.
The browser SDK handles these frames, acknowledgements, and reconnection.

The transport bounds outstanding frames and bytes. It does not use Bun's unreliable `bufferedAmount` value.
Limits are 128 unacknowledged frames, 8 MiB outstanding bytes, 3 MiB incoming frames, and 128 queued incoming messages.
Channel data is limited to 64 KiB. Presence data is limited to 8 KiB.
Room POST routes reject request bodies larger than 3 MiB while reading the request stream.

The shared process bus supplies synchronous publish and subscribe operations.
`workflowEventBus` retains its `emit/on/off` contract through `workflow:<event>` topics.
Rooms emit coalesced `room.changed` events with namespace and room filters.
Wait nodes must subscribe before an external change occurs. Room correctness uses CRDT resync, not event replay.

Run a single API replica. Sticky sessions do not provide shared state between replicas.
Room transport and snapshots do not scrub document content. Never store secrets in a room.
Logs and error messages still pass through the secret scrubber.

## Dashboard presence (Comb)

The dashboard requests a one-shot ticket with `POST /api/realtime/ticket` and its normal bearer token.
The ticket expires after 60 seconds and becomes invalid after its first WebSocket upgrade attempt.
Connect to `/api/realtime?ticket=<ticket>`. `/@swarm/realtime` accepts the same ticket.

Use namespace `presence:comb:<orgId>:<driveId>` and room name `default`.
Both IDs must match `[A-Za-z0-9_-]{1,64}`. Put the current file path in the presence payload.
The IDs must be the configured Comb drive (`AGENT_FS_DEFAULT_ORG_ID`, `AGENT_FS_DEFAULT_DRIVE_ID`), and Comb must be on.
The server does not check agent-fs drive membership: any dashboard principal with `comb.presence` sees the selections.
Only operator and active user dashboard principals may use these rooms.
Agents and page sessions cannot join them. RBAC users need `comb.presence`.
The server accepts only `join`, `leave`, and `presence` for this namespace.
It rejects `update`, `change`, `reset`, `publish`, `subscribe`, and `unsubscribe`.
Presence keeps the existing 8 KiB payload limit and never writes room state to the database.

## App realtime

An open app page uses the same dashboard ticket (`app.use` is enough to get one) and one socket.
- `presence:app:<appId>:<page>`, room `default`: who has the page open. Only `join`, `leave` and `presence`.
- `app:<appId>`, channel `rows`: the server publishes `{ model }` about 250 ms after rows of that model change (coalesced per app and model, from `withMutationLock` in `src/apps/row-store.ts`). Sockets may only `subscribe` and `unsubscribe`; nobody publishes over the socket.
`<appId>` matches `[A-Za-z0-9_-]{1,64}`: a UUID, or the readable id that `POST /api/apps/import?keepId=1` kept. That import refuses any other id.
Both need an operator or active-user dashboard principal with `app.use`, and the app must exist. Agents and page sessions get neither.
The event carries no row data: the client refetches through the normal query route. One API replica, like the rest of the bus.

## Inbox

An open inbox subscribes to namespace `inbox`, channel `changed`, with the same dashboard ticket. It joins no room.
The server sends one event right after the subscription, then at most one per second (`src/inbox/realtime.ts`). An event has no data: the page reads `GET /api/inbox` again, which has the access rules.
Tasks, approvals, workflow runs, credentials of agents and new rows in `object_events` cause an event. The progress of a task does not.
Only signed-in people can subscribe: a user token, or the operator key with a picked user. Agents, guests and page sessions can not, and nobody can publish.

## Development and verification

Regenerate the browser module after changing the browser SDK or shared document operations:

```bash
bun run build:realtime-browser
bun run check:realtime-browser
bun run tsc:check
bun run test:root -- src/tests/realtime-rooms.test.ts src/tests/realtime-transport.test.ts
bun run e2e
bun run e2e:ui
```

The browser artifact is committed and embedded in compiled API builds.
CI verifies its typecheck and freshness. The module needs no CDN or runtime bundler.
