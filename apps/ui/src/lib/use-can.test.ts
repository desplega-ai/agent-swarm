import { describe, expect, test } from "bun:test";
import type { WhoamiGrants } from "../api/types";
import {
  ADMIN_ONLY_PAGE,
  canPromptWithGrants,
  canRequestWithGrants,
  canSeeWithGrants,
  canWithGrants,
  isAdminWithGrants,
  isFreshAnswer,
  nextFreshBaseline,
} from "./use-can";

const REQUESTER: WhoamiGrants = {
  grantsAll: false,
  verbs: ["task.create.own", "task.cancel.own", "task.action.own", "task.steer.own"],
  roles: ["requester"],
};
const VIEWER: WhoamiGrants = {
  grantsAll: false,
  verbs: ["favorite.write.own", "session.presence"],
  roles: ["viewer"],
};
const ADMIN: WhoamiGrants = { grantsAll: true, verbs: [], roles: ["admin"] };
const KNOWN = { operatorTab: false, pending: false };

describe("canWithGrants", () => {
  test("an operator-key tab can do everything", () => {
    expect(
      canWithGrants(undefined, "config.write.any", { operatorTab: true, pending: false }),
    ).toBe(true);
    expect(canWithGrants(VIEWER, "task.create.own", { operatorTab: true, pending: false })).toBe(
      true,
    );
  });

  test("a missing verb is denied", () => {
    expect(canWithGrants(REQUESTER, "config.write.any", KNOWN)).toBe(false);
    expect(canWithGrants(VIEWER, "task.create.own", KNOWN)).toBe(false);
  });
});

describe("isAdminWithGrants", () => {
  test("unknown grants count as admin", () => {
    expect(isAdminWithGrants(undefined, KNOWN)).toBe(true);
    expect(isAdminWithGrants(VIEWER, { operatorTab: true, pending: false })).toBe(true);
    expect(isAdminWithGrants(VIEWER, { operatorTab: false, pending: true })).toBe(true);
  });

  test("only grantsAll is admin once grants are known", () => {
    expect(isAdminWithGrants(ADMIN, KNOWN)).toBe(true);
    expect(isAdminWithGrants(REQUESTER, KNOWN)).toBe(false);
    expect(isAdminWithGrants(VIEWER, KNOWN)).toBe(false);
  });
});

describe("canSeeWithGrants", () => {
  const SESSIONS_ONLY: WhoamiGrants = { ...REQUESTER, roles: ["support"], sections: ["sessions"] };

  test("a role sees only the pages it lists", () => {
    expect(canSeeWithGrants(SESSIONS_ONLY, "sessions", KNOWN)).toBe(true);
    expect(canSeeWithGrants(SESSIONS_ONLY, "home", KNOWN)).toBe(false);
    expect(canSeeWithGrants(SESSIONS_ONLY, "workflows", KNOWN)).toBe(false);
    expect(canSeeWithGrants({ ...SESSIONS_ONLY, sections: [] }, "sessions", KNOWN)).toBe(false);
  });

  test("an admin-only page needs grantsAll, whatever the role lists", () => {
    const configuration = { ...SESSIONS_ONLY, sections: ["configuration" as const] };
    expect(canSeeWithGrants(configuration, ADMIN_ONLY_PAGE, KNOWN)).toBe(false);
    expect(canSeeWithGrants({ ...ADMIN, sections: [] }, ADMIN_ONLY_PAGE, KNOWN)).toBe(true);
  });

  test("an older API without sections falls back to the legacy pages", () => {
    for (const section of ["home", "sessions", "files", "pages", "apps", "approvals"] as const) {
      expect(canSeeWithGrants(REQUESTER, section, KNOWN)).toBe(true);
    }
    expect(canSeeWithGrants(VIEWER, "agents", KNOWN)).toBe(true);
    expect(canSeeWithGrants(VIEWER, "tasks", KNOWN)).toBe(true);
    for (const section of ["workflows", "schedules", "usage", "people", "configuration"] as const) {
      expect(canSeeWithGrants(REQUESTER, section, KNOWN)).toBe(false);
    }
  });
});

describe("canRequestWithGrants", () => {
  const USER = { operatorTab: false, pending: false, fresh: true };

  test("a user tab waits for a fresh answer, even with restored admin grants", () => {
    expect(canRequestWithGrants({ ...USER, fresh: false, grants: ADMIN }, "config.write.any")).toBe(
      false,
    );
    expect(canRequestWithGrants({ ...USER, pending: true, grants: undefined }, "x")).toBe(false);
  });

  test("fresh grants decide the verb, and no verb needs full access", () => {
    expect(canRequestWithGrants({ ...USER, grants: REQUESTER }, "task.create.own")).toBe(true);
    expect(canRequestWithGrants({ ...USER, grants: REQUESTER }, "config.read.secrets")).toBe(false);
    expect(canRequestWithGrants({ ...USER, grants: REQUESTER })).toBe(false);
    expect(canRequestWithGrants({ ...USER, grants: ADMIN })).toBe(true);
  });
});

describe("canPromptWithGrants", () => {
  const USER = { operatorTab: false, pending: false, fresh: true };

  test("an older API that omits grants gives a user tab no prompt", () => {
    expect(canRequestWithGrants({ ...USER, grants: undefined }, "config.write.any")).toBe(true);
    expect(canPromptWithGrants({ ...USER, grants: undefined }, "config.write.any")).toBe(false);
  });

  test("a user tab needs fresh grants that hold the verb", () => {
    expect(canPromptWithGrants({ ...USER, grants: ADMIN }, "config.write.any")).toBe(true);
    expect(canPromptWithGrants({ ...USER, grants: REQUESTER }, "config.write.any")).toBe(false);
    expect(canPromptWithGrants({ ...USER, fresh: false, grants: ADMIN }, "config.write.any")).toBe(
      false,
    );
  });
});

describe("fresh whoami answers", () => {
  test("an answer counts only after the restored baseline", () => {
    const base = nextFreshBaseline(null, "a", 3);
    expect(isFreshAnswer(base, "a", 3)).toBe(false);
    expect(nextFreshBaseline(base, "a", 4)).toBe(base);
    expect(isFreshAnswer(base, "a", 4)).toBe(true);
  });

  test("another connection starts a new baseline", () => {
    const base = nextFreshBaseline(null, "a", 5);
    const other = nextFreshBaseline(base, "b", 5);
    expect(other).toEqual({ key: "b", successes: 5 });
    expect(isFreshAnswer(other, "a", 6)).toBe(false);
    expect(isFreshAnswer(other, "b", 6)).toBe(true);
  });
});
