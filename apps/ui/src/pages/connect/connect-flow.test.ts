import { describe, expect, test } from "bun:test";
import {
  appCallback,
  buildConnectorRedirect,
  connectionsForApp,
  connectionsForCustomReturnTo,
  defaultConnectorLabel,
  parseClient,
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

  test("drops return_to's own query and fragment", () => {
    const target = new URL(
      buildConnectorRedirect(
        new URL("https://mcp-preview.agent-swarm.dev/connections?step=2&client=codex#done"),
        connectUrl,
        "claude",
      ),
    );
    expect(target.origin + target.pathname).toBe("https://mcp-preview.agent-swarm.dev/connections");
    expect([...target.searchParams.keys()]).toEqual(["swarm", "code", "client"]);
    expect(target.searchParams.get("swarm")).toBe("https://swarm.example.com");
    expect(target.searchParams.get("code")).toBe("abc_DEF-123");
    expect(target.searchParams.get("client")).toBe("claude");
    expect(target.hash).toBe("");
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

  test("no connections asks the user to add one", () => {
    expect(selectConnectionStep([])).toEqual({ kind: "none" });
  });

  test("one connection is used directly", () => {
    expect(selectConnectionStep([a])).toEqual({ kind: "selected", connection: a });
  });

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
  test("skips the picker when whoami resolves a user", () => {
    const user = { id: "u1" };
    expect(resolveUserStep({ kind: "user", user })).toEqual({ kind: "self", user });
  });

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

  test("returns null so the picker shows when nothing is remembered", () => {
    expect(pickPreferredUser(users, [null, undefined, "gone"])).toBeNull();
    expect(pickPreferredUser([], ["a"])).toBeNull();
  });

  test("returns the only user when there is exactly one", () => {
    expect(pickPreferredUser([{ id: "solo" }], [null, "gone"])).toEqual({ id: "solo" });
  });
});

describe("parseClient", () => {
  test("defaults unknown clients to chatgpt and names the default label", () => {
    expect(parseClient("cursor")).toBe("cursor");
    expect(parseClient("other")).toBe("chatgpt");
    expect(parseClient(null)).toBe("chatgpt");
    expect(defaultConnectorLabel("claude")).toBe("Claude connector");
  });
});

test("Hexy Studio binds state and callback to the consenting swarm", () => {
  const callback = new URL("https://studio.example/studio/callback");
  const issued = `${callback.href}?swarm=https%3A%2F%2Fswarm.example&code=sample`;
  const state = "b".repeat(43);
  expect(parseClient("hexy")).toBe("hexy");
  const redirect = new URL(buildConnectorRedirect(callback, issued, "hexy", state));
  expect(redirect.searchParams.get("state")).toBe(state);
  expect(redirect.searchParams.get("client")).toBe("hexy");
  expect(appCallback(callback.href, null)).toBeNull();
  expect(appCallback(`${callback.href}?next=elsewhere`, issued)).toBeNull();
  expect(() => buildConnectorRedirect(callback, issued, "hexy", "short")).toThrow();
  expect(() =>
    buildConnectorRedirect(new URL("https://other.example/studio/callback"), issued, "hexy", state),
  ).toThrow();
  expect(
    new URL(buildConnectorRedirect(callback, issued, "chatgpt", state)).searchParams.has("state"),
  ).toBe(false);
});

test("an app sign-in offers only the swarm the app asked for", () => {
  const callback = "https://hexy.example/studio/callback";
  const entries = [
    { connection: "a", apiUrl: "https://api.a.example", callback },
    { connection: "b", apiUrl: "https://api.b.example/", callback },
    { connection: "old", apiUrl: "https://api.old.example", callback: undefined },
    {
      connection: "other",
      apiUrl: "https://api.c.example",
      callback: "https://other.example/studio/callback",
    },
  ];
  // No hint: every swarm that reports this callback.
  expect(connectionsForApp(callback, null, entries)).toEqual(["a", "b"]);
  expect(connectionsForApp(callback, "https://api.b.example", entries)).toEqual(["b"]);
  // The asked swarm is connected but does not report the callback, or is not connected.
  expect(connectionsForApp(callback, "https://api.old.example", entries)).toEqual([]);
  expect(connectionsForApp(callback, "https://api.unknown.example", entries)).toEqual([]);
  expect(
    connectionsForApp("https://evil.example/studio/callback", "https://api.a.example", entries),
  ).toEqual([]);
});

test("a swarm hint that is not a URL offers no swarm", () => {
  const callback = "https://hexy.example/studio/callback";
  const entries = [
    { connection: "a", apiUrl: "https://api.a.example", callback },
    { connection: "bare", apiUrl: undefined, callback },
  ];
  expect(connectionsForApp(callback, "not-a-url", entries)).toEqual([]);
  expect(connectionsForApp(callback, "", entries)).toEqual([]);
  expect(connectionsForApp(callback, null, entries)).toEqual(["a", "bare"]);
});
