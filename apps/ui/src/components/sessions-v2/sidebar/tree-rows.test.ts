import { describe, expect, test } from "bun:test";
import type {
  SessionListItem,
  SessionSectionCounts,
  SessionsListResponse,
  SessionTreeGroup,
  SessionTreeResponse,
} from "../../../api/types";
import { buildSessionGroupTree } from "../../../lib/session-groups";
import {
  type BuildTreeRowsOptions,
  buildTreeRows,
  fullListOf,
  type ListState,
  listSessionIds,
  openByDefault,
  sessionRange,
  wholeListOn,
} from "./tree-rows";

const ME = "me-1";
const counts = (total: number, extra: Partial<SessionSectionCounts> = {}) => ({
  total,
  unread: 0,
  running: 0,
  needsYou: 0,
  ...extra,
});
const tree = (
  groups: SessionTreeGroup[] = [],
  sections: Partial<SessionTreeResponse> = {},
): SessionTreeResponse => ({
  groups,
  inbox: counts(0),
  later: counts(0),
  done: counts(0),
  noGroup: counts(0),
  ...sections,
});
const session = (id: string) => ({ root: { id } }) as unknown as SessionListItem;
const page = (n: number, total = n): SessionsListResponse => ({
  sessions: Array.from({ length: n }, (_, i) => session(`s${i}`)),
  total,
  limit: 20,
  offset: 0,
});

function build(
  t: SessionTreeResponse,
  options: {
    open?: Record<string, boolean>;
    expanded?: string[];
    lists?: Record<string, ListState>;
  } & Pick<BuildTreeRowsOptions, "starredGroups" | "hiddenGroups" | "showHidden" | "starred"> = {},
) {
  return buildTreeRows({
    tree: t,
    groups: buildSessionGroupTree(t.groups, ME),
    isOpen: (id) => options.open?.[id] ?? openByDefault(id, ME),
    expanded: new Set(options.expanded ?? []),
    lists: new Map(Object.entries(options.lists ?? {})),
    starredGroups: options.starredGroups,
    hiddenGroups: options.hiddenGroups,
    showHidden: options.showHidden,
    starred: options.starred,
  });
}

describe("sessionRange", () => {
  const { rows } = build(tree([], { inbox: counts(3), noGroup: counts(2) }), {
    open: { nogroup: true },
    lists: {
      inbox: { data: page(3), failed: false },
      nogroup: {
        data: { sessions: [session("n0"), session("n1")], total: 2, limit: 20, offset: 0 },
        failed: false,
      },
    },
  });

  test("selects the sessions between two rows, in row order, either way", () => {
    expect(sessionRange(rows, "s:inbox:s0", "s:inbox:s2")).toEqual(["s0", "s1", "s2"]);
    expect(sessionRange(rows, "s:inbox:s2", "s:inbox:s0")).toEqual(["s0", "s1", "s2"]);
  });
});

describe("list selection", () => {
  const { rows } = build(tree([], { inbox: counts(3), noGroup: counts(2) }), {
    open: { nogroup: true },
    lists: {
      inbox: { data: page(3), failed: false },
      nogroup: {
        data: { sessions: [session("n0"), session("n1")], total: 2, limit: 20, offset: 0 },
        failed: false,
      },
    },
  });
  const byList = listSessionIds(rows);

  test("fullListOf: the list only when its loaded rows are exactly the selection", () => {
    const ids = byList.get("inbox");
    expect(fullListOf("inbox", ids, new Set(["s0", "s1", "s2"]))).toBe("inbox");
    expect(fullListOf("inbox", ids, new Set(["s0", "s1"]))).toBeNull();
    expect(fullListOf("inbox", ids, new Set(["s0", "s1", "s2", "n0"]))).toBeNull();
    expect(fullListOf(null, ids, new Set(["s0", "s1", "s2"]))).toBeNull();
  });

  test("wholeListOn: Select all 12 with all 10 loaded rows unchecked still holds the 2 unloaded", () => {
    expect(wholeListOn(0, 12, 10)).toBe(true);
    expect(wholeListOn(9, 12, 1)).toBe(true);
    // Every session unchecked, or nothing past the loaded rows: the selection ends.
    expect(wholeListOn(0, 12, 12)).toBe(false);
    expect(wholeListOn(0, null, 10)).toBe(false);
    expect(wholeListOn(1, null, 9)).toBe(true);
  });
});
