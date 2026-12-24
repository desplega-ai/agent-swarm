import type { IncomingMessage, Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { removeAwarenessStates } from "y-protocols/awareness";
import { z } from "zod";
import { getPage } from "../be/db";
import { findUserById, isLiveUserToken } from "../be/users";
import { isActiveUser, resolveHttpRequestAuth } from "../http/auth";
import { INBOX_NAMESPACE } from "../inbox/realtime";
import { getApiKey } from "../utils/api-key";
import { extractAndVerifyCookie } from "../utils/page-session";
import {
  authUser,
  authUserId,
  type HttpRequestAuth,
  isOperatorAuth,
} from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";
import { registerSessionTokenConnection } from "../utils/session-token-connections";
import { userAccessTopic } from "./access-topics";
import {
  authorizeRoomNamespace,
  resolveRoomNamespace,
  sessionAccessTopic,
  sessionPresenceRoot,
} from "./auth";
import { realtimeBus } from "./bus";
import {
  addWorkerSubscription,
  channelTopic,
  removeWorkerSubscription as unregisterWorkerSubscription,
} from "./channels";
import { RoomOperationSchema } from "./document";
import {
  applyRoomUpdate,
  changeRoom,
  getActiveRoom,
  getRoom,
  type LiveRoom,
  resetRoom,
  roomTopic,
  roomView,
} from "./rooms";
import { redeemRealtimeTicket } from "./tickets";

export { channelTopic, listSubscribedWorkerAgents } from "./channels";

const nameSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const messageSchema = z.object({
  id: z.number().int().nonnegative(),
  op: z.enum([
    "join",
    "leave",
    "update",
    "change",
    "reset",
    "presence",
    "subscribe",
    "unsubscribe",
    "publish",
  ]),
  name: nameSchema.default("default"),
  namespace: z.string().max(512).optional(),
  schemaVersion: z.number().int().positive().default(1),
  generation: z.string().max(100).optional(),
  snapshot: z
    .string()
    .max(2 * 1024 * 1024)
    .optional(),
  state: z.record(z.string(), z.unknown()).optional(),
  data: z.unknown().optional(),
  operations: z.array(RoomOperationSchema).max(1000).optional(),
});

type Identity = {
  agentId?: string;
  sourceTaskId?: string;
  pageId?: string;
  userId?: string;
  isOperator?: boolean;
  dashboardUserId?: string;
};
type Viewer = { userId: string; name: string; kind: "user" | "guest" | "agent" };
type AuthenticatedConnection = {
  identity: Identity;
  me: Viewer;
  runtimeId?: string;
  expiresAt: number | undefined;
  sessionToken?: { tokenId: string; check: () => Promise<void> };
};

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function identityFromHttpAuth(
  req: IncomingMessage,
  auth: HttpRequestAuth & { dashboardUserId?: string },
): AuthenticatedConnection {
  if (auth.kind === "controller") throw new Error("Controller tokens cannot use realtime");
  if (auth.kind === "agent") {
    const agentId = header(req, "x-agent-id");
    const runtimeId = header(req, "x-runtime-instance-id");
    if (agentId !== undefined && agentId !== auth.agentId)
      throw new Error("X-Agent-ID does not match token");
    if (auth.runtimeId && runtimeId !== undefined && runtimeId !== auth.runtimeId)
      throw new Error("X-Runtime-Instance-ID does not match token");
  }
  const agentId =
    auth.kind === "agent"
      ? auth.agentId
      : isOperatorAuth(auth)
        ? header(req, "x-agent-id")
        : undefined;
  const user = authUser(auth);
  const userId = authUserId(auth);
  const userTokenId = auth.kind === "user" ? auth.tokenId : undefined;
  const guestId = `guest-${crypto.randomUUID()}`;
  return {
    runtimeId:
      auth.kind === "agent" && auth.runtimeId
        ? auth.runtimeId
        : header(req, "x-runtime-instance-id"),
    identity: {
      agentId,
      sourceTaskId:
        auth.kind === "agent" ? (auth.taskId ?? undefined) : header(req, "x-source-task-id"),
      userId,
      isOperator: isOperatorAuth(auth),
      dashboardUserId: isOperatorAuth(auth) ? auth.dashboardUserId : undefined,
    } satisfies Identity,
    me: {
      userId: userId ?? agentId ?? guestId,
      name: user ? user.name : (agentId ?? `Guest ${guestId.slice(-6)}`),
      kind: user ? "user" : agentId ? "agent" : "guest",
    } as Viewer,
    expiresAt: auth.kind === "agent" ? Date.parse(auth.expiresAt) : undefined,
    ...(auth.kind === "agent"
      ? {
          sessionToken: {
            tokenId: auth.tokenId,
            check: async () => {
              const current = await resolveHttpRequestAuth(req, getApiKey(), {
                touchSessionToken: false,
              });
              if (current?.kind !== "agent" || current.tokenId !== auth.tokenId)
                throw new Error("Session token revoked or expired");
            },
          },
        }
      : userTokenId && userId
        ? {
            sessionToken: {
              tokenId: userTokenId,
              check: async () => {
                if (!(await isLiveUserToken(userTokenId, userId)))
                  throw new Error("User token revoked or expired");
              },
            },
          }
        : {}),
  };
}

async function authenticate(req: IncomingMessage): Promise<AuthenticatedConnection> {
  const auth = await resolveHttpRequestAuth(req, getApiKey());
  if (auth?.kind === "controller") throw new Error("Controller tokens cannot use realtime");
  const url = new URL(req.url ?? "/", "http://localhost");
  const ticket = url.searchParams.get("ticket");
  if (ticket) {
    const auth = redeemRealtimeTicket(ticket);
    if (!auth) throw new Error("Authentication required");
    const connection = identityFromHttpAuth(req, auth);
    // The ticket outlives the request that minted it: re-check the token it came from.
    await connection.sessionToken?.check();
    return connection;
  }
  const pageId = url.searchParams.get("pageId");
  if (pageId) {
    // Browser credentials must never authorize cross-origin socket requests.
    const origin = header(req, "origin");
    if (!origin || new URL(origin).host !== header(req, "host"))
      throw new Error("Invalid page origin");
    const page = await getPage(pageId);
    if (!page) throw new Error("Page not found");
    const session = await extractAndVerifyCookie(req, pageId);
    if (!session && page.authMode !== "public") throw new Error("Page session required");
    if (session?.uid && (await findUserById(session.uid))?.status !== "active")
      throw new Error("Viewer is inactive");
    const guestId = `guest-${crypto.randomUUID()}`;
    return {
      identity: { pageId, userId: session?.uid } satisfies Identity,
      me: {
        userId: session?.uid ?? guestId,
        name: session?.name ?? `Guest ${guestId.slice(-6)}`,
        kind: session?.uid ? "user" : "guest",
      } as Viewer,
      expiresAt: session ? session.exp * 1000 : undefined,
    };
  }
  if (!auth) throw new Error("Authentication required");
  return identityFromHttpAuth(req, auth);
}

export function attachRealtimeTransport(server: Server): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 3 * 1024 * 1024 });
  let pendingUpgrades = 0;
  let closing = false;
  // Authentication precedes upgrade on both direct and proxied paths.
  const onUpgrade = (req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
    const path = req.url?.split("?")[0];
    if (path === "/api/controllers/connect") return;
    if (
      closing ||
      (path !== "/@swarm/realtime" && path !== "/api/realtime") ||
      wss.clients.size + pendingUpgrades >= 1000
    ) {
      socket.destroy();
      return;
    }
    const rejectUpgrade = (_error: unknown) => {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    };
    pendingUpgrades++;
    void authenticate(req)
      .then((auth) => {
        if (closing || socket.destroyed) {
          socket.destroy();
          return;
        }
        return wss.handleUpgrade(req, socket, head, (ws) => connect(ws, auth, auth.runtimeId));
      }, rejectUpgrade)
      .catch(rejectUpgrade)
      .finally(() => {
        pendingUpgrades--;
      });
  };
  server.on("upgrade", onUpgrade);
  return () => {
    closing = true;
    server.off("upgrade", onUpgrade);
    for (const client of wss.clients) {
      client.close(1001, "Server shutdown");
      setTimeout(() => client.terminate(), 500).unref();
    }
    wss.close();
  };
}

/** Pause delivery during access checks and discard results superseded by a newer change. */
function watchAccess(
  topic: string,
  authorize: () => Promise<string | null>,
  evict: (reason: string) => void,
  resume?: () => void,
) {
  let admitted = false;
  let pending: Promise<string | null> | undefined;
  const recheck = () => (pending = authorize());
  const unsubscribe = realtimeBus.subscribe(topic, () => {
    const check = recheck();
    void check.then((denied) => {
      if (!admitted || check !== pending) return;
      if (denied) evict(denied);
      else {
        pending = undefined;
        resume?.();
      }
    });
  });
  return {
    suspended: () => !admitted || pending !== undefined,
    stop: () => {
      unsubscribe();
      pending = undefined;
    },
    async admit(): Promise<string | null> {
      // Check again once the listener is live. A change during the original
      // admission check or while a room loads can otherwise go unnoticed.
      for (let check: Promise<string | null> | undefined = recheck(); check; check = pending) {
        const denied = await check;
        if (check !== pending) continue;
        if (denied) return denied;
        pending = undefined;
      }
      admitted = true;
      return null;
    },
  };
}

function connect(
  ws: WebSocket,
  auth: Awaited<ReturnType<typeof authenticate>>,
  runtimeId?: string,
): void {
  const unregisterToken = auth.sessionToken
    ? registerSessionTokenConnection(auth.sessionToken.tokenId, () =>
        ws.close(1008, "Session token revoked"),
      )
    : undefined;
  void auth.sessionToken?.check().catch(() => ws.close(1008, "Session token revoked or expired"));
  const rooms = new Map<string, { room: LiveRoom; version: number; stop: () => void }>();
  const channels = new Map<string, () => void>();
  const { userId } = auth.identity;
  const userTopic = userId ? userAccessTopic(userId) : undefined;
  const isForeignUserNamespace = (namespace: string) =>
    namespace.startsWith("user:") && namespace !== `user:${userId}`;
  const pending = new Map<number, number>();
  const clientId = crypto.getRandomValues(new Uint32Array(1))[0]!;
  let seq = 0;
  let pendingBytes = 0;
  let queue = Promise.resolve();
  let queuedMessages = 0;
  let alive = true;
  let closed = false;
  let workerAgentId: string | undefined;

  const removeWorkerSubscription = () => {
    if (!workerAgentId) return;
    const agentId = workerAgentId;
    workerAgentId = undefined;
    unregisterWorkerSubscription(agentId, ws);
    realtimeBus.publish("worker.socket.disconnected", { agentId, runtimeId });
  };

  const send = (payload: Record<string, unknown>) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const frame = JSON.stringify({ ...payload, seq: ++seq });
    const bytes = Buffer.byteLength(frame);
    if (pending.size >= 128 || pendingBytes + bytes > 8 * 1024 * 1024) {
      ws.close(1013, "Client must resync");
      return;
    }
    pending.set(seq, bytes);
    pendingBytes += bytes;
    ws.send(frame);
  };
  const publishPresence = (room: LiveRoom) => {
    realtimeBus.publish(`presence:${roomTopic(room.namespace, room.name)}`, [
      ...room.awareness.getStates().values(),
    ]);
  };
  const leave = (key: string) => {
    const joined = rooms.get(key);
    if (!joined) return;
    joined.stop();
    removeAwarenessStates(joined.room.awareness, [clientId], "disconnect");
    publishPresence(joined.room);
    joined.room.lastActivity = Date.now();
    rooms.delete(key);
  };
  const checkSession = async () => {
    await auth.sessionToken?.check();
    if (auth.expiresAt && Date.now() >= auth.expiresAt)
      throw new Error(auth.sessionToken ? "Session token expired" : "Page session expired");
    if (auth.identity.pageId && !(await getPage(auth.identity.pageId)))
      throw new Error("Page no longer exists");
    if (auth.identity.userId && !isActiveUser(await findUserById(auth.identity.userId)))
      throw new Error("Viewer is inactive");
  };
  const checkUserAccess = async (namespace: string, operation: "join" | "subscribe") => {
    await checkSession();
    return await authorizeRoomNamespace(namespace, auth.identity, operation);
  };
  const unsubscribeChannel = (topic: string) => {
    channels.get(topic)?.();
    channels.delete(topic);
  };

  const handle = async (raw: string) => {
    if (closed) return;
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value.ack === "number") {
      const bytes = pending.get(value.ack);
      if (bytes !== undefined) {
        pendingBytes -= bytes;
        pending.delete(value.ack);
      }
      return;
    }
    const parsed = messageSchema.safeParse(value);
    if (!parsed.success) {
      send({
        ...(Number.isSafeInteger(value.id) && Number(value.id) >= 0 ? { id: value.id } : {}),
        type: "error",
        error: "Invalid realtime message",
      });
      return;
    }
    const msg = parsed.data;
    try {
      await checkSession();
      const resolved = await resolveRoomNamespace(msg.namespace, auth.identity);
      if ("error" in resolved) throw new Error(resolved.error);
      const namespace = resolved.namespace;
      if (namespace.startsWith("presence:comb:") && msg.name !== "default") {
        throw new Error("Comb presence uses the default room");
      }
      if (namespace.startsWith("presence:session:") && msg.name !== "default") {
        throw new Error("Session presence uses the default room");
      }
      if (namespace.startsWith("presence:app:") && msg.name !== "default") {
        throw new Error("App presence uses the default room");
      }
      const denied = await authorizeRoomNamespace(namespace, auth.identity, msg.op, msg.name);
      if (denied) throw new Error(typeof denied === "string" ? denied : "Forbidden");
      if (closed) return;
      const key = roomTopic(namespace, msg.name);
      if (msg.op === "subscribe") {
        const topic = channelTopic(namespace, msg.name);
        if (!channels.has(topic)) {
          if (channels.size >= 100) throw new Error("Channel limit exceeded");
          const access =
            userTopic && (namespace.startsWith("app:") || isForeignUserNamespace(namespace))
              ? watchAccess(
                  userTopic,
                  () =>
                    checkUserAccess(namespace, "subscribe").catch(() => "User access check failed"),
                  (error) => {
                    unsubscribeChannel(topic);
                    send({ type: "error", name: msg.name, namespace, error });
                  },
                )
              : undefined;
          const stop = realtimeBus.subscribe(topic, (data) => {
            // Channels are transient notifications, so events during the access check are dropped.
            if (!access?.suspended()) send({ type: "channel", name: msg.name, namespace, data });
          });
          channels.set(topic, () => {
            stop();
            access?.stop();
          });
          if (access) {
            const denied = await access.admit();
            if (closed) return;
            if (denied) {
              unsubscribeChannel(topic);
              throw new Error(denied);
            }
          }
          // An older server accepts this channel too, and never sends anything on it. So the page
          // polls less only after a first event.
          if (namespace === INBOX_NAMESPACE) send({ type: "channel", name: msg.name, namespace });
          if (namespace.startsWith("worker:")) {
            workerAgentId = auth.identity.agentId!;
            addWorkerSubscription(workerAgentId, ws);
            realtimeBus.publish("worker.socket.connected", { agentId: workerAgentId, runtimeId });
          }
        }
      } else if (msg.op === "unsubscribe") {
        const topic = channelTopic(namespace, msg.name);
        unsubscribeChannel(topic);
        if (namespace.startsWith("worker:")) removeWorkerSubscription();
      } else if (msg.op === "publish") {
        if (Buffer.byteLength(JSON.stringify(msg.data) ?? "null") > 64 * 1024)
          throw new Error("Channel payload exceeds 64 KiB");
        realtimeBus.publish(channelTopic(namespace, msg.name), msg.data);
      } else if (msg.op === "leave") {
        leave(key);
      } else if (msg.op === "join") {
        if (!rooms.has(key)) {
          if (rooms.size >= 100) throw new Error("Room subscription limit exceeded");
          let room: LiveRoom;
          try {
            room = await getRoom(namespace, msg.name, msg.schemaVersion, { create: false });
          } catch (error) {
            if (!(error instanceof Error) || error.message !== "room does not exist") throw error;
            // Creating a room is a write. Comb and session presence rooms take
            // only presence operations, so they check creation as a join.
            const creationDenied = await authorizeRoomNamespace(
              namespace,
              auth.identity,
              namespace.startsWith("presence:comb:") ||
                namespace.startsWith("presence:session:") ||
                namespace.startsWith("presence:app:")
                ? "join"
                : true,
            );
            if (creationDenied) throw new Error(creationDenied);
            if (closed) return;
            room = await getRoom(namespace, msg.name, msg.schemaVersion);
          }
          if (closed) return;
          const sendDeleted = () => {
            send({ type: "deleted", name: msg.name, namespace });
            leave(key);
          };
          const restorePresence = (current: LiveRoom) => {
            const joined = rooms.get(key);
            if (!joined || joined.room === current) return;
            const data = joined.room.awareness.getStates().get(clientId)?.data ?? {};
            joined.room = current;
            current.awareness.states.set(clientId, { ...auth.me, data });
            current.awareness.meta.set(clientId, { clock: 1, lastUpdated: Date.now() });
            publishPresence(current);
          };
          const sessionRoot = sessionPresenceRoot(namespace);
          const accessTopic = sessionRoot
            ? sessionAccessTopic(sessionRoot)
            : namespace.startsWith("presence:app:") || isForeignUserNamespace(namespace)
              ? userTopic
              : undefined;
          const access = accessTopic
            ? watchAccess(
                accessTopic,
                () =>
                  sessionRoot
                    ? authorizeRoomNamespace(namespace, auth.identity, "join").catch(
                        () => "Session access check failed",
                      )
                    : checkUserAccess(namespace, "join").catch(() => "User access check failed"),
                (error) => {
                  leave(key);
                  send({ type: "error", name: msg.name, namespace, error });
                },
                () => {
                  const joined = rooms.get(key);
                  if (!joined) return;
                  const current = getActiveRoom(namespace, msg.name);
                  if (!current) return sendDeleted();
                  send({ ...roomView(current, joined.version), type: "room" });
                  if (joined.room !== current) restorePresence(current);
                  else {
                    send({
                      type: "presence",
                      name: msg.name,
                      namespace,
                      peers: [...current.awareness.getStates().values()],
                    });
                  }
                },
              )
            : undefined;
          const stopRoom = realtimeBus.subscribe(key, (event) => {
            if (access?.suspended()) return;
            const view = event as ReturnType<typeof roomView> & { type: string };
            const type = view.type;
            if (type === "deleted") return sendDeleted();
            send({ ...view, type: "room", stale: view.schemaVersion !== msg.schemaVersion });
            if (type === "reset") {
              queueMicrotask(() => {
                const current = getActiveRoom(namespace, msg.name);
                if (current) restorePresence(current);
              });
            }
          });
          const stopPresence = realtimeBus.subscribe(`presence:${key}`, (peers) => {
            if (access?.suspended()) return;
            send({ type: "presence", name: msg.name, namespace, peers });
          });
          rooms.set(key, {
            room,
            version: msg.schemaVersion,
            stop: () => {
              stopRoom();
              stopPresence();
              access?.stop();
            },
          });
          if (access) {
            const denied = await access.admit();
            if (closed) return;
            if (denied) {
              leave(key);
              throw new Error(denied);
            }
          }
          room.awareness.states.set(clientId, { ...auth.me, data: {} });
          room.awareness.meta.set(clientId, { clock: 1, lastUpdated: Date.now() });
          publishPresence(room);
        }
        const room = rooms.get(key)!.room;
        send({
          id: msg.id,
          type: "result",
          me: auth.me,
          room: roomView(room, msg.schemaVersion),
          peers: [...room.awareness.getStates().values()],
        });
        return;
      } else {
        const joined = rooms.get(key);
        if (!joined) throw new Error("Join the room first");
        const room = await getRoom(namespace, msg.name, joined.version);
        if (closed || rooms.get(key) !== joined) throw new Error("Join the room first");
        joined.room = room;
        if (msg.op === "update") {
          if (
            !msg.snapshot ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(msg.snapshot)
          )
            throw new Error("Invalid CRDT update");
          await applyRoomUpdate(
            room,
            Buffer.from(msg.snapshot, "base64"),
            msg.generation ?? "",
            joined.version,
          );
        } else if (msg.op === "change") {
          if (msg.generation !== room.generation)
            throw new Error("Room generation changed. Join again.");
          await changeRoom(namespace, msg.name, msg.operations ?? [], joined.version);
        } else if (msg.op === "reset") {
          await resetRoom(namespace, msg.name, msg.state ?? {}, msg.schemaVersion);
          joined.room = await getRoom(namespace, msg.name, msg.schemaVersion);
        } else if (msg.op === "presence") {
          if (Buffer.byteLength(JSON.stringify(msg.data) ?? "null") > 8192)
            throw new Error("Presence exceeds 8 KiB");
          room.awareness.states.set(clientId, { ...auth.me, data: msg.data ?? {} });
          room.awareness.meta.set(clientId, {
            clock: (room.awareness.meta.get(clientId)?.clock ?? 0) + 1,
            lastUpdated: Date.now(),
          });
          publishPresence(room);
          room.lastActivity = Date.now();
          send({ id: msg.id, type: "result" });
          return;
        }
        room.lastActivity = Date.now();
        send({ id: msg.id, type: "result", room: roomView(joined.room, joined.version) });
        return;
      }
      send({ id: msg.id, type: "result" });
    } catch (error) {
      send({
        id: msg.id,
        type: "error",
        error: scrubSecrets(error instanceof Error ? error.message : String(error)),
      });
    }
  };

  ws.on("message", (data) => {
    if (++queuedMessages > 128) {
      ws.close(1013, "Too many pending messages");
      return;
    }
    queue = queue
      .then(() => handle(data.toString()))
      .catch(() => send({ type: "error", error: "Invalid realtime message" }))
      .finally(() => {
        queuedMessages--;
      });
  });
  ws.on("pong", () => {
    alive = true;
  });
  ws.on("error", () => ws.close(1011, "Connection failed"));
  const timer = setInterval(() => {
    if (!alive) {
      ws.close(1008, "Peer unavailable");
      return;
    }
    if (auth.expiresAt && Date.now() >= auth.expiresAt) {
      ws.close(1008, auth.sessionToken ? "Session token expired" : "Page session expired");
      return;
    }
    alive = false;
    ws.ping();
    void checkSession().catch(() =>
      ws.close(
        1008,
        auth.sessionToken ? "Session token revoked or expired" : "Session no longer valid",
      ),
    );
    for (const { room } of rooms.values()) {
      const meta = room.awareness.meta.get(clientId);
      if (meta) meta.lastUpdated = Date.now();
    }
  }, 15_000);
  timer.unref();
  ws.on("close", () => {
    unregisterToken?.();
    closed = true;
    clearInterval(timer);
    for (const key of rooms.keys()) leave(key);
    for (const stop of channels.values()) stop();
    channels.clear();
    removeWorkerSubscription();
  });
  send({ type: "hello", me: auth.me });
}
