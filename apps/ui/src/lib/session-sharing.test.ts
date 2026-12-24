import { describe, expect, test } from "bun:test";
import type { SessionShares } from "../api/types";
import {
  addPerson,
  isReadOnlyAccess,
  mentionAccess,
  setEveryone,
  setPerson,
  sharesInput,
} from "./session-sharing";

const base: SessionShares = {
  everyone: "none",
  users: [{ userId: "eze", access: "write", createdAt: "2026-10-18T10:00:00.000Z" }],
};

describe("isReadOnlyAccess", () => {
  test("only an explicit read locks the composer", () => {
    expect(isReadOnlyAccess("read")).toBe(true);
    expect(isReadOnlyAccess("write")).toBe(false);
    expect(isReadOnlyAccess("owner")).toBe(false);
    // Older servers omit `access`: the composer stays as today.
    expect(isReadOnlyAccess(undefined)).toBe(false);
  });
});

describe("share state helpers", () => {
  test("a new person lands at Can view", () => {
    expect(addPerson(base, "mar", "taras").users).toEqual([
      base.users[0],
      { userId: "mar", access: "read" },
    ]);
  });

  test("adding the owner or someone already added changes nothing", () => {
    expect(addPerson(base, "taras", "taras")).toBe(base);
    expect(addPerson(base, "eze", "taras")).toBe(base);
  });

  test("changes and removes a person", () => {
    expect(setPerson(base, "eze", "read").users[0].access).toBe("read");
    expect(setPerson(base, "eze", "remove").users).toEqual([]);
  });

  test("sets general access and builds the PUT body without timestamps", () => {
    const next = setEveryone(base, "read");
    expect(sharesInput(next)).toEqual({
      everyone: "read",
      users: [{ userId: "eze", access: "write" }],
    });
  });
});

describe("mentionAccess", () => {
  const ana = { id: "ana", name: "Ana Ruiz" };
  const sam = { id: "sam", name: "Sam Lee" };
  const session = {
    ownerId: "taras",
    shares: { everyone: "none" as const, users: [] as SessionShares["users"] },
  };
  const shared = (access: "read" | "write") => ({
    ...session,
    shares: { ...session.shares, users: [{ userId: "ana", access, createdAt: "" }] },
  });
  const owner = {
    people: [ana],
    picked: ["ana"],
    session,
    viewerId: "taras",
    mayShare: true,
  };
  const none = { shareWith: [], notice: null };

  test("the owner's picks get edit access", () => {
    expect(mentionAccess({ ...owner, people: [ana, sam], picked: ["ana", "sam", "gone"] })).toEqual(
      {
        shareWith: ["ana", "sam"],
        notice: "Ana Ruiz and Sam Lee will get edit access when you send.",
      },
    );
    expect(mentionAccess({ ...owner, session: shared("read") }).shareWith).toEqual(["ana"]);
  });

  test("a pasted link shares nothing and says so", () => {
    expect(mentionAccess({ ...owner, picked: [] })).toEqual({
      shareWith: [],
      notice: "Ana Ruiz won't get access. Pick a name from the @ list to share.",
    });
  });

  test("says nothing when nothing changes", () => {
    expect(mentionAccess({ ...owner, session: shared("write") })).toEqual(none);
    expect(mentionAccess({ ...owner, people: [{ id: "taras", name: "Me" }] })).toEqual(none);
    expect(mentionAccess({ ...owner, session: { ...session, ownerId: null } })).toEqual(none);
    const open = { ...session, shares: { everyone: "write" as const, users: [] } };
    expect(mentionAccess({ ...owner, session: open })).toEqual(none);
  });

  test("only the owner, with a role that can share, gives access", () => {
    expect(mentionAccess({ ...owner, viewerId: "sam" })).toEqual({
      shareWith: [],
      notice: "Ana Ruiz won't get access. Only the session owner can share it.",
    });
    expect(mentionAccess({ ...owner, viewerId: "sam", session: shared("read") })).toEqual(none);
    expect(mentionAccess({ ...owner, mayShare: false })).toEqual({
      shareWith: [],
      notice: "Ana Ruiz won't get access. Your role can't share sessions.",
    });
  });
});
