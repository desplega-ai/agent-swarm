import { describe, expect, test } from "bun:test";
import { parseSessionPeer } from "./session-presence";

function raw(connection: string, id: string, name: string, typing = false, extra = {}) {
  return {
    userId: connection,
    kind: "user",
    data: { v: 1, who: { id, name }, typing, t: 1 },
    ...extra,
  };
}

describe("parseSessionPeer", () => {
  test("drops agents, wrong versions, and peers without a who", () => {
    expect(parseSessionPeer(raw("c1", "u1", "Eze", false, { kind: "agent" }))).toBeNull();
    expect(parseSessionPeer({ userId: "c1", data: { v: 2, who: { id: "u1" }, t: 1 } })).toBeNull();
    expect(parseSessionPeer({ userId: "c1", data: { v: 1, t: 1 } })).toBeNull();
    expect(parseSessionPeer({ userId: "", data: { v: 1, who: { id: "u1" }, t: 1 } })).toBeNull();
  });
});
