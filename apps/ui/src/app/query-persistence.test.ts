import { describe, expect, test } from "bun:test";
import { dehydrate, QueryClient } from "@tanstack/react-query";
import { paletteSearchKey } from "../lib/command-palette/identity";
import {
  MAX_PERSISTED_SESSION_TASKS,
  restorePersistedCache,
  shouldPersistQuery,
} from "./query-persistence";

const connection = { apiUrl: "http://swarm.test", apiKey: "operator-key" };

describe("shouldPersistQuery", () => {
  test("only allowlisted roots are dehydrated: no agent-fs, Cmd+K, favorites, page bodies, person detail, model groups or other roots", () => {
    const client = new QueryClient();
    client.setQueryData(["agent-fs", "http://fs.test", "user-1", "org-1", "drive-1", "ls", "/"], {
      entries: [],
    });
    client.setQueryData(["agent-fs", "http://fs.test", "user-1", null, null, "me"], {
      userId: "user-1",
    });
    client.setQueryData(paletteSearchKey(connection, "tasks", "deploy", 8), []);
    client.setQueryData(["favorites", "key", undefined], { favoriteIds: ["group-1"] });
    client.setQueryData(["page-metadata", "page-1"], { id: "page-1", body: "{}" });
    client.setQueryData(["user", "user-1", { recentEvents: null }], { user: { id: "user-1" } });
    client.setQueryData(["model-groups", "list"], []);
    client.setQueryData(["page", "page-1"], { id: "page-1", body: "<html>" });
    client.setQueryData(["page-meta", "page-1"], { id: "page-1", title: "Page" });
    client.setQueryData(["memory", {}], { memories: [] });
    client.setQueryData(["users", { recentEvents: null }], { users: [] });
    client.setQueryData(["tasks"], []);
    client.setQueryData(["status"], { ok: true });
    client.setQueryData(["config", "env-presence", "SWARM_ORG_NAME"], { SWARM_ORG_NAME: false });

    const keys = dehydrate(client, { shouldDehydrateQuery: shouldPersistQuery }).queries.map(
      (query) => query.queryKey[0],
    );
    expect(keys.sort()).toEqual(["config", "page-meta", "status", "tasks", "users"]);
    client.clear();
  });

  test("task sub-queries and long session details stay in memory, task details and short sessions persist", () => {
    const client = new QueryClient();
    const tasks = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `t${i}` }));
    client.setQueryData(["task", "t1", "session-logs"], [{ id: "log" }]);
    client.setQueryData(["task", "t1", "context"], { prompt: "x" });
    client.setQueryData(["task", "t1"], { id: "t1" });
    client.setQueryData(["session", "short", null], { chain: tasks(MAX_PERSISTED_SESSION_TASKS) });
    client.setQueryData(["session", "long", null], {
      chain: tasks(MAX_PERSISTED_SESSION_TASKS + 1),
    });

    const keys = dehydrate(client, { shouldDehydrateQuery: shouldPersistQuery }).queries.map(
      (query) => query.queryKey.slice(0, 3).join("/"),
    );
    expect(keys.sort()).toEqual(["session/short/", "task/t1"]);
    client.clear();
  });

  test("a restored snapshot from an older build drops queries this build keeps in memory", () => {
    const old = new QueryClient();
    old.setQueryData(["user", "user-1", { recentEvents: null }], { id: "user-1", title: "" });
    old.setQueryData(["tasks"], []);
    const snapshot = JSON.stringify({
      buster: "ui-test",
      timestamp: Date.now(),
      clientState: dehydrate(old),
    });

    const restored = restorePersistedCache(snapshot);
    expect(restored.buster).toBe("ui-test");
    expect(restored.clientState.queries.map((query) => query.queryKey[0])).toEqual(["tasks"]);
    old.clear();
  });
});
