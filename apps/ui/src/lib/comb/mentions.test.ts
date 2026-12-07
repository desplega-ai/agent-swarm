import { describe, expect, test } from "bun:test";
import type { DriveMember } from "../agent-fs/types";
import { hasSwarmMarker } from "./markers";
import {
  activeMentionQuery,
  collectMentionIds,
  insertMention,
  labelMembers,
  mentionPicks,
  mentionRoute,
  pickerItems,
  splitMentions,
} from "./mentions";

function member(userId: string, email: string, displayName: string | null = null): DriveMember {
  return { userId, email, displayName };
}

describe("insertMention", () => {
  test("keeps the text after the caret and reuses a following space", () => {
    const next = insertMention("@al can you check?", { start: 0, end: 3 }, "Alice Lee");
    expect(next.text).toBe("@Alice Lee can you check?");
    expect(next.caret).toBe("@Alice Lee ".length);
  });
});

describe("collectMentionIds", () => {
  const picked = new Map([
    ["Alice", "u-alice"],
    ["Alice Lee", "u-alee"],
    ["bob", "u-bob"],
  ]);

  test("returns the ids of the picked labels written in the body, in body order", () => {
    expect(collectMentionIds("@bob and @Alice, please", picked)).toEqual(["u-bob", "u-alice"]);
  });

  test("prefers the longest picked label and ignores partial names", () => {
    expect(collectMentionIds("@Alice Lee can you check?", picked)).toEqual(["u-alee"]);
    expect(collectMentionIds("@bobby and @alice.smith", picked)).toEqual([]);
  });

  test("a typed name that was not picked mentions nobody", () => {
    const labeled = labelMembers([member("u-admin", "admin@x.io")]);
    expect(labeled[0].label).toBe("admin");
    expect(collectMentionIds("ask @admin", new Map())).toEqual([]);
    expect(collectMentionIds("@Ann, ask @admin", new Map([["Ann", "u-ann"]]))).toEqual(["u-ann"]);
  });
});

describe("labelMembers", () => {
  test("a label that would read as the @swarm marker is reserved", () => {
    const labeled = labelMembers([
      member("1", "swarm@x.io"),
      member("2", "fan@x.io", "Swarm Fan"),
      member("3", "swarm@y.io", "swarm"),
    ]);
    expect(labeled.map((l) => l.label)).toEqual(["swarm@x.io", "fan", "swarm@y.io"]);
    for (const { label } of labeled) expect(hasSwarmMarker(`@${label} please`)).toBe(false);
  });
});

describe("a disambiguated label round trip", () => {
  test("pick, insert, send, and render the chip", () => {
    const alexB = member("u-alex-b", "alex.b@y.io", "alex");
    const labeled = labelMembers([member("u-alex-a", "alex.a@x.io", "Alex"), alexB]);
    const item = pickerItems(labeled, "alex.b")[0];
    expect(item).toMatchObject({ label: "alex (alex.b)", userId: "u-alex-b" });

    const text = "cc @alex.b";
    const range = activeMentionQuery(text, text.length) as { start: number; end: number };
    const next = insertMention(text, range, item.label);
    const body = `${next.text}please`;
    expect(body).toBe("cc @alex (alex.b) please");

    const picked = new Map([[item.label, item.userId as string]]);
    expect(collectMentionIds(body, picked)).toEqual(["u-alex-b"]);
    expect(splitMentions(body, [alexB])).toEqual([
      { kind: "text", text: "cc " },
      { kind: "mention", text: "@alex (alex.b)", mention: alexB },
      { kind: "text", text: " please" },
    ]);
  });
});

describe("mentionPicks", () => {
  const ann = { userId: "u-ann", email: "ann@x.io", displayName: "Ann Lee" };
  const bob = { userId: "u-bob", email: "bob@x.io", displayName: null };

  test("maps each mention token of a saved comment to its user id", () => {
    const picks = mentionPicks("@Ann Lee and @bob, please check", [ann, bob]);
    expect([...picks]).toEqual([
      ["Ann Lee", "u-ann"],
      ["bob", "u-bob"],
    ]);
    // An edit that keeps a token keeps its mention. A removed token drops it.
    expect(collectMentionIds("@Ann Lee, please check", picks)).toEqual(["u-ann"]);
  });
});

describe("mentionRoute", () => {
  const drive = { orgId: "org-1", driveId: "drive-1" };

  test("opens a root comment's thread on its file, from either stored path form", () => {
    const entry = { path: "comb-qa/notes.md", commentId: "c-1" };
    expect(mentionRoute(drive, entry)).toBe("/file/~/org-1/drive-1/comb-qa/notes.md?comment=c-1");
    expect(mentionRoute(drive, { ...entry, path: "/comb-qa/notes.md" })).toBe(
      "/file/~/org-1/drive-1/comb-qa/notes.md?comment=c-1",
    );
  });
});
