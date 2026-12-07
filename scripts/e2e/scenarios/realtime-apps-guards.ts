import WebSocket from "ws";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { registerAgent } from "./knowledge-helpers";

type Frame = Record<string, unknown> & { type?: string; id?: number; seq?: number };

export async function openSocket(
  baseUrl: string,
  query: string,
  headers: Record<string, string> = {},
) {
  const url = new URL(`/api/realtime?${query}`, baseUrl.replace(/^http/, "ws"));
  const ws = new WebSocket(url, { headers: { Origin: baseUrl, ...headers } });
  const frames: Frame[] = [];
  const waiters: { p: (f: Frame) => boolean; r: (f: Frame | null) => void }[] = [];
  ws.on("message", (raw) => {
    const f = JSON.parse(raw.toString()) as Frame;
    if (typeof f.seq === "number" && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ ack: f.seq }));
    }
    const w = waiters.find((x) => x.p(f));
    if (w) {
      waiters.splice(waiters.indexOf(w), 1);
      w.r(f);
    } else frames.push(f);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const next = (p: (f: Frame) => boolean, ms = 3_000) => {
    const i = frames.findIndex(p);
    if (i >= 0) return Promise.resolve(frames.splice(i, 1)[0]!);
    return new Promise<Frame | null>((r) => {
      const w = { p, r };
      waiters.push(w);
      setTimeout(() => {
        const at = waiters.indexOf(w);
        if (at >= 0) {
          waiters.splice(at, 1);
          r(null);
        }
      }, ms);
    });
  };
  let id = 0;
  const request = (m: Record<string, unknown>) => {
    const mine = ++id;
    ws.send(JSON.stringify({ id: mine, ...m }));
    return next((f) => f.id === mine && (f.type === "result" || f.type === "error"));
  };
  return { ws, request, next, frames };
}

/** Who may use app realtime: a worker's key with X-Agent-ID and a user without `app.use` get nothing. */
export const realtimeAppsGuards: Scenario = {
  name: "realtime-apps-guards",
  order: 52,
  async run(ctx) {
    const agent = await registerAgent(ctx, "realtime-apps-guards");
    let response = await ctx.api("POST", "/api/apps", {
      body: {
        name: `E2E realtime guards ${ctx.nonce}`,
        definition: {
          models: { item: { columns: { title: { kind: "string" } } } },
          queries: { items: { model: "item" } },
          defaultPage: "home",
          pages: {
            home: {
              title: "Home",
              root: "who",
              elements: {
                who: { type: "AvatarStack", props: { users: { $state: "/presence/names" } } },
              },
            },
          },
        },
      },
    });
    expectStatus(response, [201], "create the app");
    const appId = String(asRecord(asRecord(response.json).app).id);
    const sockets: WebSocket[] = [];
    let cleanUp = async () => {};
    try {
      // A worker (swarm key + X-Agent-ID) is not a dashboard viewer.
      const worker = await openSocket(ctx.baseUrl, "", {
        Authorization: `Bearer ${ctx.apiKey}`,
        "X-Agent-ID": agent,
      });
      sockets.push(worker.ws);
      const workerSub = await worker.request({
        op: "subscribe",
        namespace: `app:${appId}`,
        name: "rows",
      });
      expect(
        workerSub?.type === "error",
        `a worker cannot subscribe: ${JSON.stringify(workerSub)}`,
      );
      const workerJoin = await worker.request({
        op: "join",
        namespace: `presence:app:${appId}:home`,
        name: "default",
        schemaVersion: 1,
      });
      expect(
        workerJoin?.type === "error",
        `a worker cannot join presence: ${JSON.stringify(workerJoin)}`,
      );

      // A user whose role lacks `app.use` still gets a ticket (session presence) but no app realtime.
      // The first user is the last admin: create one to keep, then the app user.
      const observerCreated = await ctx.api("POST", "/api/users", {
        body: { name: `guards admin ${ctx.nonce}`, status: "active" },
      });
      expectStatus(observerCreated, [200], "create the presence observer");
      const observerId = asString(asRecord(asRecord(observerCreated.json).user).id, "observer id");
      const created = await ctx.api("POST", "/api/users", {
        body: { name: `guards app user ${ctx.nonce}`, status: "active" },
      });
      expectStatus(created, [200], "create the app user");
      const userId = asString(asRecord(asRecord(created.json).user).id, "user id");
      const roleName = `guards-no-apps-${ctx.nonce}`.toLowerCase();
      response = await ctx.api("POST", "/api/rbac/roles", {
        body: { name: roleName, areas: { "sessions-tasks": "view" } },
      });
      expectStatus(response, [201], "create a role without apps");
      const rolePath = `/api/rbac/roles/${asString(asRecord(response.json).id, "role id")}`;
      const setRole = async (role: string) =>
        expectStatus(
          await ctx.api("PUT", `/api/users/${userId}/roles`, { body: { roles: [role] } }),
          [200],
          `give the user ${role}`,
        );
      cleanUp = async () => {
        // The user may be suspended after these checks. Reactivate it before
        // restoring the assignment for cleanup.
        await ctx.api("PATCH", `/api/users/${userId}`, { body: { status: "active" } });
        await setRole("viewer");
        expectStatus(await ctx.api("DELETE", rolePath), [200], "delete the role without apps");
      };
      const mintToken = async (id: string) => {
        const minted = await ctx.api("POST", `/api/users/${id}/mcp-tokens`, {
          body: { label: "guards" },
        });
        expectStatus(minted, [200], "mint the user token");
        return asString(asRecord(minted.json).plaintext, "token");
      };
      const token = await mintToken(userId);
      const channel = `app:${appId}`;
      const presence = `presence:app:${appId}:home`;
      const connectUser = async (apiKey: string, label: string, expected: "result" | "error") => {
        const ticket = await ctx.api("POST", "/api/realtime/ticket", { apiKey });
        expectStatus(ticket, [200], `${label} gets a ticket`);
        const user = await openSocket(ctx.baseUrl, `ticket=${asRecord(ticket.json).ticket}`);
        sockets.push(user.ws);
        const userSub = await user.request({
          op: "subscribe",
          namespace: channel,
          name: "rows",
        });
        expect(userSub?.type === expected, `${label} subscribes: ${JSON.stringify(userSub)}`);
        const userJoin = await user.request({
          op: "join",
          namespace: presence,
          name: "default",
          schemaVersion: 1,
        });
        expect(userJoin?.type === expected, `${label} joins presence: ${JSON.stringify(userJoin)}`);
        return user;
      };
      await setRole(roleName);
      (await connectUser(token, roleName, "error")).ws.close();
      await setRole("viewer");
      const viewer = await connectUser(token, "viewer", "result");
      const viewerLeave = await viewer.request({
        op: "leave",
        namespace: presence,
        name: "default",
      });
      expect(viewerLeave?.type === "result", "viewer leaves presence before the revocation cases");
      viewer.ws.close();

      const observer = await connectUser(await mintToken(observerId), "observer", "result");
      let presenceSeq = 0;
      const observePeer = async (present: boolean) => {
        const frame = await observer.next((f) => {
          if (f.type !== "presence" || f.namespace !== presence || (f.seq ?? 0) <= presenceSeq) {
            return false;
          }
          const peers = asRecords(f, "peers");
          return (
            peers.some((peer) => peer.userId === observerId) &&
            peers.some((peer) => peer.userId === userId) === present
          );
        });
        if (frame?.seq !== undefined) presenceSeq = frame.seq;
        return frame !== null;
      };
      await setRole("requester");
      const requester = await connectUser(token, "requester", "result");

      // Five quick writes reach an operator socket as one event.
      response = await ctx.api("POST", "/api/realtime/ticket");
      expectStatus(response, [200], "operator gets a ticket");
      const operator = await openSocket(ctx.baseUrl, `ticket=${asRecord(response.json).ticket}`);
      sockets.push(operator.ws);
      const sub = await operator.request({ op: "subscribe", namespace: channel, name: "rows" });
      expect(sub?.type === "result", `an operator subscribes: ${JSON.stringify(sub)}`);
      const writeRow = async (title: string) => {
        const written = await ctx.api("POST", `/api/apps/${appId}/models/item/rows`, {
          body: { values: { title } },
        });
        expectStatus(written, [201], "create a row");
      };
      const isRowsEvent = (f: Frame) => f.type === "channel" && f.namespace === channel;
      for (let i = 0; i < 5; i++) await writeRow(`row ${i}`);
      const first = await operator.next(isRowsEvent);
      expect(first !== null, "a rows event arrives");
      expect(
        (await requester.next(isRowsEvent)) !== null,
        "requester receives rows before revocation",
      );
      const second = await operator.next(isRowsEvent, 800);
      expect(second === null, `five quick writes make one event: ${JSON.stringify(second)}`);

      const expectRevoked = async (
        user: typeof requester,
        label: string,
        revoke: () => Promise<void>,
      ) => {
        expect(await observePeer(true), `observer sees the peer join before ${label}`);
        await revoke();
        const eviction = (namespace: string) =>
          user.next((f) => f.type === "error" && f.id === undefined && f.namespace === namespace);
        const [channelError, presenceError, peerLeft] = await Promise.all([
          eviction(channel),
          eviction(presence),
          observePeer(false),
        ]);
        await writeRow(`after ${label}`);
        expect(
          (await operator.next(isRowsEvent)) !== null,
          `operator receives rows after ${label}`,
        );
        const rowEvent = await user.next(isRowsEvent, 300);
        expect(
          channelError && presenceError && peerLeft && !rowEvent,
          `${label} evicts app rows and presence (rows error ${!!channelError}, presence error ${!!presenceError}, observer saw peer leave ${peerLeft}, row event ${!!rowEvent})`,
        );
        user.ws.close();
      };

      await expectRevoked(requester, "role reassignment", () => setRole(roleName));

      expectStatus(
        await ctx.api("PATCH", rolePath, { body: { areas: { apps: "view" } } }),
        [200],
        "give the custom role app access",
      );
      const roleHolder = await connectUser(token, roleName, "result");
      await expectRevoked(roleHolder, "role PATCH", async () =>
        expectStatus(
          await ctx.api("PATCH", rolePath, { body: { areas: { "sessions-tasks": "view" } } }),
          [200],
          "remove app access from the custom role",
        ),
      );

      await setRole("requester");
      const suspended = await connectUser(token, "requester", "result");
      await expectRevoked(suspended, "suspension", async () =>
        expectStatus(
          await ctx.api("PATCH", `/api/users/${userId}`, { body: { status: "suspended" } }),
          [200],
          "suspend the active requester",
        ),
      );
    } finally {
      for (const ws of sockets) ws.close();
      await cleanUp();
      await ctx.api("DELETE", `/api/apps/${appId}`);
    }
  },
};
