import { describe, expect, test } from "bun:test";
import { sessionGroupKey, sessionResourceGroupOf } from "../../../../src/assets/key";
import type { SessionTreeGroup } from "../api/types";
import {
  buildSessionGroupTree,
  defaultSessionKey,
  groupKeyOf,
  groupSlug,
  groupTargets,
  groupWriteBlock,
  PERSONAL_WRITE_REASON,
  renamedGroupKey,
  resourceOfGroupKey,
  restoreKey,
} from "./session-groups";

const ME = "me-1";

function group(
  key: string,
  lastActivityAt: string,
  counts: Partial<Omit<SessionTreeGroup, "key" | "lastActivityAt">> = {},
): SessionTreeGroup {
  return { key, lastActivityAt, total: 1, unread: 0, running: 0, needsYou: 0, ...counts };
}

describe("buildSessionGroupTree", () => {
  test("nests groups by slash and adds a parent for every prefix", () => {
    const tree = buildSessionGroupTree(
      [
        group("shared/northwind/pricing/", "2026-10-21T10:00:00.000Z", { total: 4, unread: 2 }),
        group("shared/northwind/ios/", "2026-10-21T09:00:00.000Z", { total: 3, running: 1 }),
        group("shared/infra/", "2026-10-20T09:00:00.000Z", { total: 2, needsYou: 1 }),
      ],
      ME,
    );
    expect(tree.myGroups.map((node) => node.key)).toEqual(["shared/northwind/", "shared/infra/"]);
    const northwind = tree.myGroups[0];
    expect(northwind.name).toBe("northwind");
    expect(northwind.own).toEqual({ total: 0, unread: 0, running: 0, needsYou: 0 });
    expect(northwind.children.map((node) => node.name)).toEqual(["pricing", "ios"]);
    expect(northwind.lastActivityAt).toBe("2026-10-21T10:00:00.000Z");
  });

  test("a personal group whose path a shared group also uses gets the lock", () => {
    const tree = buildSessionGroupTree(
      [
        group(`personal/${ME}/infra/`, "2026-10-21T10:00:00.000Z"),
        group("shared/infra/", "2026-10-21T09:00:00.000Z"),
        group(`personal/${ME}/notes/`, "2026-10-21T08:00:00.000Z"),
      ],
      ME,
    );
    const byKey = new Map(tree.myGroups.map((node) => [node.key, node]));
    expect(byKey.get(`personal/${ME}/infra/`)?.privateClash).toBe(true);
    expect(byKey.get("shared/infra/")?.privateClash).toBe(false);
    expect(byKey.get(`personal/${ME}/notes/`)?.privateClash).toBe(false);
  });

  test("other people's personal groups go under Shared with me, one node per owner", () => {
    const tree = buildSessionGroupTree(
      [
        group("personal/lena/notes/q4/", "2026-10-21T08:00:00.000Z", { total: 2, unread: 1 }),
        group("personal/lena/", "2026-10-21T09:00:00.000Z"),
        group("personal/marco/drafts/", "2026-10-21T10:00:00.000Z", { total: 3 }),
      ],
      ME,
    );
    expect(tree.myGroups).toEqual([]);
    expect(tree.sharedWithMe.map((owner) => owner.ownerId)).toEqual(["marco", "lena"]);
    const lena = tree.sharedWithMe[1];
    expect(lena.groups.map((node) => node.name)).toEqual(["", "notes › q4"]);
    expect(lena.subtree).toEqual({ total: 3, unread: 1, running: 0, needsYou: 0 });
    expect(tree.sharedWithMeTotal).toBe(6);
  });

  test("with no picked user, every personal group belongs to another person", () => {
    const tree = buildSessionGroupTree(
      [
        group(`personal/${ME}/notes/`, "2026-10-21T10:00:00.000Z"),
        group("shared/x/", "2026-10-21T09:00:00.000Z"),
      ],
      null,
    );
    expect(tree.myGroups.map((node) => node.key)).toEqual(["shared/x/"]);
    expect(tree.sharedWithMe.map((owner) => owner.ownerId)).toEqual([ME]);
  });
});

describe("move targets and new groups (Phase 5)", () => {
  test("a group name becomes one safe key segment", () => {
    expect(groupSlug("  QA Bulk  ")).toBe("qa-bulk");
    expect(groupSlug("task:123 / sub")).toBe("task123--sub");
    expect(groupSlug("..")).toBe("");
    expect(renamedGroupKey("shared/a/b/", "New Name")).toBe("shared/a/new-name/");
    expect(renamedGroupKey("shared/a/", "!!")).toBeNull();
  });
});

describe("Undo keys and personal writes (Phase 5 fixes)", () => {
  test("restoreKey sends null only when null gives the same key back", () => {
    expect(defaultSessionKey("r1")).toBe("shared/task:r1/");
    expect(restoreKey("r1", "shared/task:r1/")).toBeNull();
    expect(restoreKey("r1", `personal/${ME}/task:r1/`)).toBe(`personal/${ME}/task:r1/`);
    expect(restoreKey("r1", "shared/schedule:s9/")).toBe("shared/schedule:s9/");
    expect(restoreKey("r1", "shared/northwind/pricing/")).toBe("shared/northwind/pricing/");
    // Another session's default key is not this one's.
    expect(restoreKey("r1", "shared/task:r2/")).toBe("shared/task:r2/");
  });

  test("only writes into a personal key need a user token", () => {
    expect(groupWriteBlock(`personal/${ME}/notes/`, false)).toBe(PERSONAL_WRITE_REASON);
    expect(groupWriteBlock(`personal/${ME}/notes/`, true)).toBeNull();
    expect(groupWriteBlock("shared/infra/", false)).toBeNull();
    // No group (a move out of a personal group) works on the operator key.
    expect(groupWriteBlock(null, false)).toBeNull();
  });
});

describe("source sections (sources Phase 5)", () => {
  const at = (hour: number) => `2026-10-25T${String(hour).padStart(2, "0")}:00:00.000Z`;
  const labels = {
    "shared/slack/c0eng00001/": "#eng",
    "shared/slack/d0dm000001/": "DM · Lena",
    "shared/telegram/-1001/": "Northwind ops",
  };
  const tree = buildSessionGroupTree(
    [
      group("shared/telegram/-1001/", at(9), { total: 2 }),
      group("shared/slack/c0eng00001/", at(8), { total: 3, unread: 1 }),
      group("shared/slack/d0dm000001/", at(11), { total: 1, running: 1 }),
      group("shared/slack/c0ops00001/", at(7)),
      group("shared/infra/", at(6)),
    ],
    ME,
    labels,
  );

  test("source keys leave My groups, and so every move and Start in target", () => {
    expect(tree.myGroups.map((node) => node.key)).toEqual(["shared/infra/"]);
    expect(tree.myGroupsTotal).toBe(1);
    expect(groupTargets(tree, ME).map((target) => target.key)).toEqual(["shared/infra/"]);
  });
});

describe("resource sections", () => {
  const at = (hour: number) => `2026-10-25T${String(hour).padStart(2, "0")}:00:00.000Z`;
  const labels = {
    "shared/page:p1/": "Pricing review",
    "shared/workflow:w1/": "Nightly digest",
    [`personal/${ME}/schedule:s1/`]: "Morning sweep",
    "shared/app:a1/": "Support desk",
    "shared/app:a1/action:send/": "send",
    "personal/lena/workflow:w9/": "Lena's flow",
  };
  const tree = buildSessionGroupTree(
    [
      group("shared/page:p1/", at(9), { total: 2, unread: 1 }),
      group("shared/page:0f3a9c12-dead-beef-0000-000000000000/", at(8)),
      group("shared/workflow:w1/", at(7), { total: 3, running: 1 }),
      group(`personal/${ME}/schedule:s1/`, at(6)),
      group("shared/app:a1/action:send/", at(5), { needsYou: 1 }),
      group("personal/lena/workflow:w9/", at(4)),
      group("shared/infra/", at(3)),
    ],
    ME,
    labels,
  );

  test("resource keys leave My groups, and so every move and Start in target", () => {
    expect(tree.myGroups.map((node) => node.key)).toEqual(["shared/infra/"]);
    expect(groupTargets(tree, ME).map((target) => target.key)).toEqual(["shared/infra/"]);
  });
});

/** The server's rule (`src/assets/key.ts`) and this one must file every key the same way. */
describe("group rule parity with the server", () => {
  const keys = [
    "shared/",
    "shared/task:t1/",
    "shared/thread:t1/",
    `personal/${ME}/`,
    `personal/${ME}/task:t1/`,
    `personal/${ME}/schedule:s1/`,
    "personal/lena/workflow:w9/",
    "shared/page:p1/",
    "shared/workflow:w1/",
    "shared/workflow:w1/task:c1/",
    "shared/schedule:s1/",
    "shared/script:x1/",
    "shared/fs:agent-fs:f1/",
    "shared/app:a1/",
    "shared/app:a1/action:send/",
    "shared/app:a1/action:send/task:t1/",
    "shared/page:p1/action:x/",
    "shared/northwind/",
    "shared/northwind/page:p1/",
    "shared/northwind/workflow:w1/",
    "shared/northwind/task:t1/",
    "shared/release:v2/",
    "shared/footask:x/",
    "shared/slack/c1/thread:1.2/",
    "shared/slack/d1/task:t1/",
  ];

  test("groupKeyOf matches sessionGroupKey", () => {
    for (const key of keys) expect([key, groupKeyOf(key)]).toEqual([key, sessionGroupKey(key)]);
  });

  test("resourceOfGroupKey matches sessionResourceGroupOf", () => {
    for (const key of keys) {
      expect([key, resourceOfGroupKey(key)]).toEqual([key, sessionResourceGroupOf(key)]);
    }
  });
});
