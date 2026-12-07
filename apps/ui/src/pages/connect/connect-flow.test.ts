import { describe, expect, test } from "bun:test";
import {
  buildConnectorRedirect,
  connectionsForCustomReturnTo,
  pickPreferredUser,
  resolveUserStep,
  selectConnectionStep,
  validateReturnTo,
} from "./connect-flow";

describe("validateReturnTo", () => {
  test("accepts the built-in connector pages, without their query or fragment", () => {
    expect(validateReturnTo("https://mcp.agent-swarm.dev/connections")?.toString()).toBe(
      "https://mcp.agent-swarm.dev/connections",
    );
    expect(
      validateReturnTo("https://mcp-preview.agent-swarm.dev/connections?x=1#y")?.toString(),
    ).toBe("https://mcp-preview.agent-swarm.dev/connections");
  });

  test("rejects another path on an allowed origin", () => {
    const connectUrl =
      "https://mcp.agent-swarm.dev/connections?swarm=https%3A%2F%2Fswarm.test&code=dummy_code";
    for (const raw of [
      "https://mcp.agent-swarm.dev/other-path?extra=dummy#frag",
      "https://mcp.agent-swarm.dev/",
      "https://mcp-preview.agent-swarm.dev/connections/extra",
    ]) {
      expect(validateReturnTo(raw, { extraOrigins: [connectUrl] })).toBeNull();
    }
  });

  test("rejects missing, malformed, unlisted and look-alike origins", () => {
    for (const raw of [
      null,
      "",
      "not a url",
      "javascript:alert(1)",
      "http://mcp.agent-swarm.dev/connections",
      "https://evil.example.com/connections",
      "https://mcp.agent-swarm.dev.evil.com/connections",
      "https://evil.com@mcp.agent-swarm.dev/connections",
      "https://user:pass@mcp.agent-swarm.dev/connections",
    ]) {
      expect(validateReturnTo(raw)).toBeNull();
    }
  });

  test("accepts the exact https CONNECTOR_CONNECT_URL page reported by discovery", () => {
    const raw = "https://connector.example.com/connect";
    expect(validateReturnTo(raw)).toBeNull();
    expect(
      validateReturnTo(raw, { extraOrigins: ["https://connector.example.com/connect?a=1"] }),
    ).not.toBeNull();
    expect(
      validateReturnTo(raw, { extraOrigins: ["https://connector.example.com/other"] }),
    ).toBeNull();
    expect(
      validateReturnTo("http://connector.example.com/connect", {
        extraOrigins: ["http://connector.example.com/connect"],
      }),
    ).toBeNull();
  });

  test("accepts http://localhost on any port only when allowed", () => {
    const raw = "http://localhost:3000/connections";
    expect(validateReturnTo(raw)).toBeNull();
    expect(validateReturnTo(raw, { allowLocalhost: true })?.toString()).toBe(raw);
    expect(validateReturnTo("http://127.0.0.1:3000/x", { allowLocalhost: true })).toBeNull();
  });
});

describe("connectionsForCustomReturnTo", () => {
  test("binds a custom destination to the swarms that report it", () => {
    const trusted = { id: "trusted" };
    const hostile = { id: "hostile" };
    const discovered = [
      { connection: trusted, connectUrl: "https://mcp.agent-swarm.dev/connections" },
      { connection: hostile, connectUrl: "https://attacker.example.com/grab" },
    ];
    expect(
      connectionsForCustomReturnTo("https://attacker.example.com/grab?x=1", discovered),
    ).toEqual([hostile]);
    expect(connectionsForCustomReturnTo("https://other.example.com/connect", discovered)).toEqual(
      [],
    );
    expect(
      connectionsForCustomReturnTo("https://attacker.example.com/grab", [
        { connection: trusted, connectUrl: null },
      ]),
    ).toEqual([]);
  });
});

describe("buildConnectorRedirect", () => {
  const connectUrl =
    "https://mcp.agent-swarm.dev/connections?swarm=https%3A%2F%2Fswarm.example.com&code=abc_DEF-123";

  test("replaces the base with return_to, keeps swarm and code, appends client", () => {
    const target = buildConnectorRedirect(
      new URL("http://localhost:3000/connections"),
      connectUrl,
      "chatgpt",
    );
    expect(target).toBe(
      "http://localhost:3000/connections?swarm=https%3A%2F%2Fswarm.example.com&code=abc_DEF-123&client=chatgpt",
    );
  });

  test("refuses a connect URL without a code", () => {
    expect(() =>
      buildConnectorRedirect(
        new URL("https://mcp.agent-swarm.dev/connections"),
        "https://mcp.agent-swarm.dev/connections?swarm=x",
        "chatgpt",
      ),
    ).toThrow();
  });
});

describe("selectConnectionStep", () => {
  const a = { id: "a" };
  const b = { id: "b" };

  test("several connections need a pick unless the hint matches one", () => {
    expect(selectConnectionStep([a, b])).toEqual({ kind: "pick", connections: [a, b] });
    expect(selectConnectionStep([a, b], "b")).toEqual({ kind: "selected", connection: b });
    expect(selectConnectionStep([a, b], "missing")).toEqual({
      kind: "pick",
      connections: [a, b],
    });
  });
});

describe("resolveUserStep", () => {
  test("asks for a pick for an operator key or an older server", () => {
    expect(resolveUserStep({ kind: "operator", user: null })).toEqual({ kind: "pick" });
    expect(resolveUserStep(null)).toEqual({ kind: "pick" });
  });
});

describe("pickPreferredUser", () => {
  const users = [{ id: "a" }, { id: "b" }];

  test("returns the first candidate that names a listed user", () => {
    expect(pickPreferredUser(users, [null, "missing", "b", "a"])).toEqual({ id: "b" });
  });
});
