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
      const joinRoom = async (label: string, apiKey: string) => {
        const minted = await api("POST", "/api/realtime/ticket", { apiKey });
        expectStatus(minted, [200], `${label} gets a realtime ticket`);
        const ticket = asString(asRecord(minted.json).ticket, "realtime ticket");
        const socket = await openSocket(baseUrl, `ticket=${ticket}`);
        try {
          return await socket.request({ op: "join", ...room });
        } finally {
          socket.ws.close();
        }
      };
      const roomRead = await api("GET", roomPath, { apiKey: reader.apiKey });
      const roomJoin = await joinRoom("requester", reader.apiKey);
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
        if ("apiKey" in options) {
          const joined = await joinRoom(label, options.apiKey);
          expect(joined?.type === "result", `${label} joins the owner's room`);
          expect(
            asRecord(asRecord(joined.room).state).value === value,
            `${label} joins with the stored room value`,
          );
        }
      }
    } finally {
      await stop();
    }
  },
};
