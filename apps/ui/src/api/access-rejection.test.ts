import { describe, expect, test } from "bun:test";
import {
  accessId,
  isKeyRejection,
  noteForbidden,
  noteUnauthorized,
  subscribeAdmissionRefusal,
  subscribeKeyRejection,
  whoamiQueryKey,
} from "./access-rejection";

const ORIGIN = "http://localhost:5274";
const KEY = "aswt_0123456789abcd"; // gitleaks:allow (fake test key)
const connection = { apiUrl: "https://swarm.example.com", apiKey: KEY };
const bearer = { Authorization: `Bearer ${KEY}` };

describe("isKeyRejection", () => {
  test("a request to the API with the saved key", () => {
    expect(isKeyRejection("https://swarm.example.com/api/tasks", bearer, connection, ORIGIN)).toBe(
      true,
    );
  });

  test("an API under a path prefix", () => {
    const prefixed = { ...connection, apiUrl: "https://example.com/swarm/" };
    expect(isKeyRejection("https://example.com/swarm/api/apps", bearer, prefixed, ORIGIN)).toBe(
      true,
    );
    expect(isKeyRejection("https://example.com/other/api/apps", bearer, prefixed, ORIGIN)).toBe(
      false,
    );
    expect(isKeyRejection("https://example.com/swarmy/api", bearer, prefixed, ORIGIN)).toBe(false);
  });

  test("not the agent-fs proxy: agent-fs answers those", () => {
    expect(
      isKeyRejection("https://swarm.example.com/agentfs/orgs/1/files", bearer, connection, ORIGIN),
    ).toBe(false);
    expect(isKeyRejection("/agentfs/health", bearer, connection, ORIGIN)).toBe(false);
  });

  test("not another host", () => {
    expect(isKeyRejection("https://telemetry.example.com/v1/x", bearer, connection, ORIGIN)).toBe(
      false,
    );
  });

  test("not without the saved key", () => {
    const url = "https://swarm.example.com/api/tasks";
    expect(isKeyRejection(url, undefined, connection, ORIGIN)).toBe(false);
    expect(isKeyRejection(url, { Authorization: "Bearer other" }, connection, ORIGIN)).toBe(false);
    expect(isKeyRejection(url, bearer, { ...connection, apiKey: "" }, ORIGIN)).toBe(false);
  });
});

describe("noteUnauthorized", () => {
  test("notifies with the access id, never the key", () => {
    const seen: string[] = [];
    const stop = subscribeKeyRejection((id) => seen.push(id));
    noteUnauthorized("https://swarm.example.com/api/tasks", bearer, connection, ORIGIN);
    noteUnauthorized("https://swarm.example.com/agentfs/x", bearer, connection, ORIGIN);
    stop();
    noteUnauthorized("https://swarm.example.com/api/tasks", bearer, connection, ORIGIN);
    expect(seen).toEqual([accessId(connection)]);
    expect(seen[0]).not.toContain(KEY);
  });
});

describe("accessId and whoamiQueryKey", () => {
  test("two keys that share their last characters stay apart", () => {
    const twin = { ...connection, apiKey: "aswt_9999999999abcd" }; // gitleaks:allow (fake test key)
    expect(accessId(twin)).not.toBe(accessId(connection));
    expect(whoamiQueryKey(twin.apiUrl, twin.apiKey)).not.toEqual(
      whoamiQueryKey(connection.apiUrl, connection.apiKey),
    );
    expect(whoamiQueryKey(connection.apiUrl, KEY).join("|")).not.toContain(KEY.slice(-8));
  });
});

describe("noteForbidden", () => {
  const admission = { error: "Forbidden: admission: missing permission 'task.create.own'" };

  test("notifies for an admission refusal of a request to the API", () => {
    const seen: string[] = [];
    const stop = subscribeAdmissionRefusal((id) => seen.push(id));
    const url = "https://swarm.example.com/api/tasks";
    noteForbidden(url, bearer, connection, ORIGIN, admission);
    // Another 403 (a share check) is not a role change.
    noteForbidden(url, bearer, connection, ORIGIN, { error: "Ask the owner to share it." });
    noteForbidden(url, bearer, connection, ORIGIN, null);
    noteForbidden("https://swarm.example.com/agentfs/x", bearer, connection, ORIGIN, admission);
    noteForbidden(url, { Authorization: "Bearer other" }, connection, ORIGIN, admission);
    stop();
    noteForbidden(url, bearer, connection, ORIGIN, admission);
    expect(seen).toEqual([accessId(connection)]);
  });
});
