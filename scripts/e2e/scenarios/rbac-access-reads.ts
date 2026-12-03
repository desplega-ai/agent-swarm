import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { userOf } from "./platform-helpers";
import { openSocket } from "./realtime-apps-guards";

export const rbacAccessReads: Scenario = {
  name: "rbac-access-reads",
  order: 609.7,
  async run(ctx) {
    const { api, baseUrl, stop } = await ctx.startFixtureSut("base-db", {
      RBAC_ENABLED: "true",
      RBAC_DEFAULT_ROLE: "admin",
    });
    const sockets: Awaited<ReturnType<typeof openSocket>>[] = [];
    try {
      const createPerson = async (label: string) => {
        const created = await api("POST", "/api/users", {
          body: { name: `${label} ${ctx.nonce}`, status: "active" },
        });
        expectStatus(created, [200], `create ${label}`);
        const id = userOf(created.json).id;
        const minted = await api("POST", `/api/users/${id}/mcp-tokens`, { body: {} });
        expectStatus(minted, [200], `mint the ${label} token`);
        return { id, apiKey: asString(asRecord(minted.json).plaintext, "user token") };
      };
      const owner = await createPerson("KV owner");
      const reader = await createPerson("KV requester");
      const admin = await createPerson("KV admin");
      const namespace = `user:${owner.id}`;
      const listPath = `/api/kv/_/${encodeURIComponent(namespace)}`;
      const getPath = `${listPath}/sample`;
      const value = `owner value ${ctx.nonce}`;
      expectStatus(
        await api("PUT", getPath, { apiKey: owner.apiKey, body: { value } }),
        [200],
        "owner writes their KV while holding the grant-all role",
      );
      const room = { namespace, name: "private-room", schemaVersion: 1 };
      expectStatus(
        await api("POST", "/api/rooms/reset", {
          apiKey: owner.apiKey,
          body: { ...room, state: { value } },
        }),
        [200],
        "owner creates their room while holding the grant-all role",
      );
      for (const id of [owner.id, reader.id]) {
        expectStatus(
          await api("PUT", `/api/users/${id}/roles`, { body: { roles: ["requester"] } }),
          [200],
          "assign requester",
        );
      }
      const read = await api("GET", getPath, { apiKey: reader.apiKey });
      const list = await api("GET", listPath, { apiKey: reader.apiKey });
      expect(
        read.status === 403 && list.status === 403,
        `requester must receive 403 when reading another user's KV (get ${read.status}, list ${list.status})`,
      );

      const roomPath = `/api/rooms/get?namespace=${encodeURIComponent(namespace)}&name=${room.name}`;
      const connect = async (label: string, apiKey: string) => {
        const minted = await api("POST", "/api/realtime/ticket", { apiKey });
        expectStatus(minted, [200], `${label} gets a realtime ticket`);
        const ticket = asString(asRecord(minted.json).ticket, "realtime ticket");
        const socket = await openSocket(baseUrl, `ticket=${ticket}`);
        sockets.push(socket);
        return socket;
      };
      const roomRead = await api("GET", roomPath, { apiKey: reader.apiKey });
      const requesterSocket = await connect("requester", reader.apiKey);
      const roomJoin = await requesterSocket.request({ op: "join", ...room });
      expect(
        roomRead.status === 403 && roomJoin?.type === "error",
        `requester is denied another user's room (HTTP ${roomRead.status}, socket ${roomJoin?.type})`,
      );

      const agentId = crypto.randomUUID();
      expectStatus(
        await api("POST", "/api/agents", { agentId, body: { name: `KV agent ${ctx.nonce}` } }),
        [201],
        "register the KV agent",
      );
      for (const [label, options] of [
        ["owner", { apiKey: owner.apiKey }],
        ["admin", { apiKey: admin.apiKey }],
        ["agent", { agentId }],
        ["operator", {}],
      ] as const) {
        const allowed = await api("GET", getPath, options);
        expectStatus(allowed, [200], `${label} reads the owner's KV`);
        expect(asRecord(allowed.json).value === value, `${label} sees the stored value`);

        const roomRead = await api("GET", roomPath, options);
        expectStatus(roomRead, [200], `${label} reads the owner's room`);
        expect(
          asRecord(asRecord(asRecord(roomRead.json).room).state).value === value,
          `${label} reads the stored room value`,
        );
      }

      const ownerSocket = await connect("owner", owner.apiKey);
      const adminSocket = await connect("admin", admin.apiKey);
      const channel = { namespace, name: "private-channel" };
      for (const [label, socket] of [
        ["owner", ownerSocket],
        ["admin", adminSocket],
      ] as const) {
        const joined = await socket.request({ op: "join", ...room });
        expect(joined?.type === "result", `${label} joins the owner's room`);
        expect(
          asRecord(asRecord(joined.room).state).value === value,
          `${label} joins with the stored room value`,
        );
        const subscribed = await socket.request({ op: "subscribe", ...channel });
        expect(subscribed?.type === "result", `${label} subscribes to the owner's channel`);
      }

      // Keep another admin for the last-admin guard and use it to edit and publish.
      const publisher = await createPerson("KV publisher");
      const publisherSocket = await connect("publisher", publisher.apiKey);
      const publisherJoined = await publisherSocket.request({ op: "join", ...room });
      expect(publisherJoined?.type === "result", "editor joins the owner's room");
      // The access check window is short, so repeat the concurrent save and reset.
      for (let round = 1; round <= 100; round++) {
        const roundValue = `after role save ${round} ${ctx.nonce}`;
        const [saved, edited] = await Promise.all([
          api("PUT", `/api/users/${admin.id}/roles`, { body: { roles: ["admin"] } }),
          publisherSocket.request({ op: "reset", ...room, state: { value: roundValue } }),
        ]);
        expectStatus(saved, [200], "save the same admin role");
        expect(edited?.type === "result", "reset the owner's room during the role save");
        const read = await api("GET", roomPath, { apiKey: admin.apiKey });
        expectStatus(read, [200], "read the room after the role save and reset");
        const current = asRecord(asRecord(read.json).room);
        const frame = await adminSocket.next(
          (f) =>
            f.namespace === namespace &&
            f.name === room.name &&
            (f.type === "error" ||
              f.type === "deleted" ||
              (f.type === "room" && asRecord(f.state).value === roundValue)),
        );
        expect(
          frame?.type === "room" &&
            frame.generation === current.generation &&
            frame.snapshot === current.snapshot &&
            JSON.stringify(frame.state) === JSON.stringify(current.state),
          `round ${round}: admin missed the current room state and generation after an unchanged role save (frame ${frame?.type ?? "missing"})`,
        );
      }

      expectStatus(
        await api("PUT", `/api/users/${admin.id}/roles`, { body: { roles: ["requester"] } }),
        [200],
        "demote the subscribing admin",
      );
      const eviction = (name: string) =>
        adminSocket.next(
          (f) =>
            f.type === "error" &&
            f.id === undefined &&
            f.namespace === namespace &&
            f.name === name,
        );
      const [roomError, channelError] = await Promise.all([
        eviction(room.name),
        eviction(channel.name),
      ]);
      const updatedValue = `after demotion ${ctx.nonce}`;
      expectStatus(
        await api("POST", "/api/rooms/change", {
          body: { ...room, operations: [{ type: "set", path: ["value"], value: updatedValue }] },
        }),
        [200],
        "change the owner's room after demotion",
      );
      const published = await publisherSocket.request({
        op: "publish",
        ...channel,
        data: updatedValue,
      });
      expect(published?.type === "result", "publish to the owner's channel after demotion");

      const roomUpdate = await ownerSocket.next(
        (f) =>
          f.type === "room" &&
          f.namespace === namespace &&
          f.name === room.name &&
          asRecord(f.state).value === updatedValue,
      );
      expect(
        roomUpdate && asRecord(roomUpdate.state).value === updatedValue,
        "owner receives the room update",
      );
      const channelUpdate = await ownerSocket.next(
        (f) => f.type === "channel" && f.namespace === namespace && f.name === channel.name,
      );
      expect(channelUpdate?.data === updatedValue, "owner receives the channel update");
      const [adminRoom, adminChannel] = await Promise.all([
        adminSocket.next(
          (f) =>
            f.type === "room" &&
            f.namespace === namespace &&
            f.name === room.name &&
            asRecord(f.state).value === updatedValue,
          300,
        ),
        adminSocket.next(
          (f) => f.type === "channel" && f.namespace === namespace && f.name === channel.name,
          300,
        ),
      ]);
      expect(
        roomError && channelError && !adminRoom && !adminChannel,
        `demotion evicts the admin from both subscriptions (room error ${!!roomError}, channel error ${!!channelError}, room update ${!!adminRoom}, channel update ${!!adminChannel})`,
      );
    } finally {
      for (const socket of sockets) socket.ws.close();
      await stop();
    }
  },
};
