import { describe, expect, test } from "bun:test";
import { PresenceClient, type PresenceSocket, type PresenceStatus } from "./presence-client";

const NAMESPACE = "presence:comb:org:drive";

class FakeSocket implements PresenceSocket {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  closed: number | null = null;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.closed = code ?? 1000;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  frame(value: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
  requests(op: string) {
    return this.sent.filter((m) => m.op === op);
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(getTicket: () => Promise<string> = async () => `t${Math.random()}`) {
  const sockets: FakeSocket[] = [];
  const peers: (readonly unknown[])[] = [];
  const statuses: PresenceStatus[] = [];
  const client = new PresenceClient({
    namespace: NAMESPACE,
    getTicket,
    socketUrl: (ticket) => `ws://api/api/realtime?ticket=${ticket}`,
    onPeers: (list) => peers.push(list),
    onStatus: (status) => statuses.push(status),
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    retryDelay: () => 0,
  });
  return { client, sockets, peers, statuses };
}

describe("PresenceClient", () => {
  test("joins the drive room, acks every frame, and reports peers", async () => {
    const { client, sockets, peers, statuses } = setup(async () => "ticket-1");
    client.start();
    await tick();
    const socket = sockets[0];
    expect(socket.url).toBe("ws://api/api/realtime?ticket=ticket-1");
    socket.open();
    socket.frame({ type: "hello", seq: 1, me: { userId: "guest-1" } });
    const [join] = socket.requests("join");
    expect(join).toMatchObject({
      op: "join",
      name: "default",
      namespace: NAMESPACE,
      schemaVersion: 1,
    });
    socket.frame({ id: join.id, type: "result", seq: 2, peers: [{ userId: "a" }] });
    socket.frame({ type: "presence", namespace: NAMESPACE, seq: 3, peers: [{ userId: "b" }] });
    // Another namespace is not this room.
    socket.frame({ type: "presence", namespace: "presence:comb:x:y", seq: 4, peers: [] });
    expect(socket.sent.filter((m) => "ack" in m).map((m) => m.ack)).toEqual([1, 2, 3, 4]);
    expect(peers).toEqual([[{ userId: "a" }], [{ userId: "b" }]]);
    expect(statuses).toEqual(["connecting", "open"]);
    client.stop();
  });

  test("retries when the ticket request fails, stops when it is refused", async () => {
    let calls = 0;
    const flaky = setup(async () => {
      calls++;
      if (calls === 1) throw new Error("network");
      return "t";
    });
    flaky.client.start();
    await tick();
    await tick();
    await tick();
    expect(flaky.sockets).toHaveLength(1);
    flaky.client.stop();

    const refused = setup(async () => {
      throw Object.assign(new Error("403"), { status: 403 });
    });
    refused.client.start();
    await tick();
    await tick();
    expect(refused.sockets).toHaveLength(0);
    expect(refused.statuses.at(-1)).toBe("denied");
    // A denied client stays down.
    refused.client.start();
    await tick();
    expect(refused.sockets).toHaveLength(0);
  });

  test("a refused join closes the socket without retrying", async () => {
    const { client, sockets, statuses } = setup();
    client.start();
    await tick();
    sockets[0].open();
    const [join] = sockets[0].requests("join");
    sockets[0].frame({
      id: join.id,
      type: "error",
      seq: 1,
      error: "Comb presence requires dashboard authentication",
    });
    expect(sockets[0].closed).toBe(1000);
    expect(statuses.at(-1)).toBe("denied");
    await tick();
    expect(sockets).toHaveLength(1);
  });
});
