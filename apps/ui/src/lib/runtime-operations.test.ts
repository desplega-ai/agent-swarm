import { describe, expect, test } from "bun:test";
import type { ExtensionInstallResult, ExtensionVersionRuntimeOperations } from "../api/types";
import {
  autoGrantedSentence,
  draftChange,
  draftSelection,
  EMPTY_DRAFT,
  grantAndActivatePlan,
  grantsApply,
  installedVersion,
  installGrantsNotice,
  overGrantLimit,
  toggleDraft,
  versionRunsAs,
} from "./runtime-operations";

function ops(partial: Partial<ExtensionVersionRuntimeOperations>) {
  return {
    version: 2,
    contentHash: "hash",
    used: [],
    granted: [],
    ungranted: [],
    unsupported: [],
    ...partial,
  } satisfies ExtensionVersionRuntimeOperations;
}

function installResult(
  extension: {
    activeVersion: number;
    version: number;
    enabled?: boolean;
    identityMode?: "legacy" | "principal";
  },
  runtimeOperations: ExtensionVersionRuntimeOperations | null,
  grants: {
    autoGranted?: string[];
    waitingOperations?: string[];
    autoGrantSkipped?: string | null;
  } = {},
) {
  return {
    extension: { enabled: false, ...extension } as ExtensionInstallResult["extension"],
    runtimeOperations,
    ...grants,
  };
}

describe("grantsApply", () => {
  test("a principal install applies the grants of its active and staged versions", () => {
    expect(grantsApply("principal", { active: true })).toBe(true);
    expect(grantsApply("principal", { active: false, identityMode: "legacy" })).toBe(true);
  });

  test("the active version of a legacy install runs as its agent and ignores grants", () => {
    expect(grantsApply("legacy", { active: true })).toBe(false);
    expect(grantsApply("legacy", { active: true, identityMode: "principal" })).toBe(false);
  });

  test("a staged version of a legacy install applies grants unless its row is legacy", () => {
    expect(grantsApply("legacy", { active: false, identityMode: "principal" })).toBe(true);
    expect(grantsApply("legacy", { active: false })).toBe(true);
    expect(grantsApply("legacy", { active: false, identityMode: "legacy" })).toBe(false);
  });
});

describe("autoGrantedSentence", () => {
  test("names what the call granted in the same step", () => {
    expect(autoGrantedSentence(["db-query", "get-tasks"])).toBe(
      "Granted db-query, get-tasks in the same step.",
    );
  });

  test("nothing granted, or an older API without the field: no sentence", () => {
    expect(autoGrantedSentence([])).toBeNull();
    expect(autoGrantedSentence(undefined)).toBeNull();
  });
});

describe("installGrantsNotice", () => {
  const granted = ops({ used: ["get-tasks"], granted: ["get-tasks"] });

  test("an install that granted what the code uses and activated it: no warning", () => {
    expect(
      installGrantsNotice(
        installResult({ activeVersion: 2, version: 2, identityMode: "principal" }, granted, {
          autoGranted: ["get-tasks"],
        }),
      ),
    ).toBeNull();
  });

  test("an operation that no grant allows keeps the new version staged, also for an admin", () => {
    expect(
      installGrantsNotice(
        installResult(
          { activeVersion: 1, version: 2, enabled: true, identityMode: "principal" },
          ops({ used: ["get-tasks"], granted: ["get-tasks"], unsupported: ["cancel-task"] }),
          { autoGranted: ["get-tasks"] },
        ),
      ),
    ).toEqual({
      staged: true,
      version: 2,
      reason: "No grant allows cancel-task, which its code calls.",
    });
  });

  test("over the grant limit, the reason is the response's autoGrantSkipped", () => {
    expect(
      installGrantsNotice(
        installResult(
          { activeVersion: 1, version: 2, enabled: true, identityMode: "principal" },
          ops({ used: ["get-tasks"], ungranted: ["get-tasks"] }),
          { autoGranted: [], autoGrantSkipped: "The version would hold more than 64 grants." },
        ),
      )?.reason,
    ).toBe(
      "The version would hold more than 64 grants. Its code calls get-tasks without a grant. An admin's activation grants them in the same step.",
    );
  });

  test("a caller who may not grant leaves it staged, also on a legacy install", () => {
    expect(
      installGrantsNotice(
        installResult(
          { activeVersion: 1, version: 2, enabled: true, identityMode: "legacy" },
          ops({ used: ["db-query"], ungranted: ["db-query"] }),
        ),
      ),
    ).toEqual({
      staged: true,
      version: 2,
      reason:
        "Its code calls db-query without a grant. An admin's activation grants them in the same step.",
    });
  });

  test("a staged version names only the new operation, not the ones an upgrade keeps", () => {
    expect(
      installGrantsNotice(
        installResult(
          { activeVersion: 1, version: 2, enabled: true, identityMode: "legacy" },
          ops({ used: ["db-query", "slack-post"], ungranted: ["db-query", "slack-post"] }),
          { waitingOperations: ["slack-post"] },
        ),
      )?.reason,
    ).toBe(
      "Its code calls slack-post without a grant. An admin's activation grants them in the same step.",
    );
  });

  test("a staged version names an operation with the reason that the server gives", () => {
    const entry = "get-task-details (less than the legacy agent can do: read its own tasks)";
    expect(
      installGrantsNotice(
        installResult(
          { activeVersion: 1, version: 2, enabled: true, identityMode: "legacy" },
          ops({ used: ["get-task-details"], ungranted: ["get-task-details"] }),
          { waitingOperations: [entry] },
        ),
      )?.reason,
    ).toStartWith(`Its code calls ${entry} without a grant.`);
  });

  test("a disabled extension keeps a new version staged with its grants", () => {
    expect(
      installGrantsNotice(
        installResult({ activeVersion: 1, version: 2, identityMode: "principal" }, granted, {
          autoGranted: ["get-tasks"],
        }),
      ),
    ).toEqual({
      staged: true,
      version: 2,
      reason: "The extension is disabled, so the new version waits. Activate it under Versions.",
    });
  });

  test("an active principal version without its grants warns which calls are denied", () => {
    expect(
      installGrantsNotice(
        installResult(
          { activeVersion: 1, version: 1, identityMode: "principal" },
          ops({
            version: 1,
            used: ["db-query"],
            ungranted: ["db-query"],
            unsupported: ["cancel-task"],
          }),
        ),
      ),
    ).toEqual({
      staged: false,
      version: 1,
      reason:
        "No grant allows cancel-task, which its code calls. Its code calls db-query without a grant. Each call is denied until an admin grants it under Runtime access.",
    });
  });

  test("a reinstall that matched the active version after a rollback is not staged", () => {
    // The newest version is v2 (other code). The install granted v1, the version it matched.
    const result = installResult(
      { activeVersion: 1, version: 2, enabled: true, identityMode: "principal" },
      ops({ version: 1, used: ["db-query"], granted: ["db-query"] }),
      { autoGranted: ["db-query"] },
    );
    expect(installedVersion(result)).toBe(1);
    expect(installGrantsNotice(result)).toBeNull();
  });

  test("over the grant limit, the staged reason does not promise an automatic grant", () => {
    const granted = Array.from({ length: 64 }, (_, i) => `kv-namespace:ext:n${i}`);
    expect(
      installGrantsNotice(
        installResult(
          { activeVersion: 1, version: 2, enabled: true, identityMode: "principal" },
          ops({ used: ["get-tasks", ...granted], granted, ungranted: ["get-tasks"] }),
        ),
      )?.reason,
    ).toBe(
      "Its code calls get-tasks without a grant. A version holds at most 64 grants. Remove grants first.",
    );
  });

  test("a staged version names the calls that no grant can be matched to", () => {
    const call = "ctx.swarm.memory_search({ scope }) (hooks.ts:6, its scope is not known)";
    expect(
      installGrantsNotice(
        installResult(
          { activeVersion: 1, version: 2, enabled: true, identityMode: "legacy" },
          ops({ unmapped: [call] }),
        ),
      )?.reason,
    ).toBe(`No grant can be matched to these calls, so they may be denied: ${call}.`);
  });

  test("the active version of a legacy install ignores grants: no warning", () => {
    expect(
      installGrantsNotice(
        installResult(
          { activeVersion: 2, version: 2, identityMode: "legacy" },
          ops({ used: ["db-query"], ungranted: ["db-query"], unsupported: ["cancel-task"] }),
        ),
      ),
    ).toBeNull();
  });

  test("no runtime operations from an older API: no warning", () => {
    expect(
      installGrantsNotice(
        installResult({ activeVersion: 1, version: 1, identityMode: "principal" }, null),
      ),
    ).toBeNull();
  });
});

describe("grantAndActivatePlan", () => {
  test("adds only what the code uses without a grant, never a list to replace", () => {
    expect(
      grantAndActivatePlan({
        operations: ["db-query"],
        granted: ["get-config", "slack-post"],
        ungranted: ["db-query"],
      }),
    ).toEqual({ add: ["db-query"], force: false, overLimit: false });
  });

  test("an older 409 without granted still adds only the missing operations", () => {
    // A replace built from it would delete a grant prepared meanwhile: the add keeps it.
    expect(grantAndActivatePlan({ operations: ["get-tasks"] })).toEqual({
      add: ["get-tasks"],
      force: false,
      overLimit: false,
    });
  });

  test("an admin's 409 lists only what no grant allows: add the ungranted ones, then force", () => {
    // The 409's granted list (get-config) is never sent: another admin may have changed it.
    expect(
      grantAndActivatePlan({
        operations: ["cancel-task"],
        granted: ["get-config"],
        ungranted: ["get-tasks"],
      }),
    ).toEqual({ add: ["get-tasks"], force: true, overLimit: false });
  });

  test("nothing to grant: only a forced activation is left", () => {
    expect(
      grantAndActivatePlan({ operations: ["cancel-task"], granted: ["get-tasks"], ungranted: [] }),
    ).toEqual({ add: [], force: true, overLimit: false });
  });

  test("over the grant limit: the plan says so instead of sending a change the API refuses", () => {
    const granted = Array.from({ length: 64 }, (_, i) => `kv-namespace:ext:n${i}`);
    expect(
      grantAndActivatePlan({ operations: ["cancel-task"], granted, ungranted: ["get-tasks"] }),
    ).toEqual({ add: ["get-tasks"], force: true, overLimit: true });
  });
});

describe("grant drafts", () => {
  test("a save sends only the ticks, and keeps a grant that another admin revoked revoked", () => {
    // The admin saw db-query granted and ticked get-tasks.
    const draft = toggleDraft(EMPTY_DRAFT, "get-tasks", true, ["db-query"]);
    // Another tab revoked db-query: the refetched grants are empty.
    expect(draftSelection([], draft)).toEqual(["get-tasks"]);
    expect(draftChange([], draft)).toEqual({ add: ["get-tasks"], remove: [] });
  });

  test("an untick removes only that grant, and a grant set meanwhile stays", () => {
    const draft = toggleDraft(EMPTY_DRAFT, "db-query", false, ["db-query", "slack-post"]);
    expect(draftSelection(["db-query", "slack-post"], draft)).toEqual(["slack-post"]);
    expect(draftChange(["db-query", "slack-post"], draft)).toEqual({
      add: [],
      remove: ["db-query"],
    });
  });

  test("a tick and an untick of one operation cancel out, and a change that already holds sends nothing", () => {
    const back = toggleDraft(
      toggleDraft(EMPTY_DRAFT, "get-tasks", true, []),
      "get-tasks",
      false,
      [],
    );
    expect(back).toEqual({ add: [], remove: [] });
    // The admin ticked get-tasks, and another admin granted it meanwhile.
    expect(draftChange(["get-tasks"], toggleDraft(EMPTY_DRAFT, "get-tasks", true, []))).toEqual({
      add: [],
      remove: [],
    });
  });

  test("an undone untick leaves nothing, so a revoke in another tab is not undone by a later save", () => {
    // slack-post is granted and unused. The admin unticks it, then ticks it again.
    const undone = toggleDraft(
      toggleDraft(EMPTY_DRAFT, "slack-post", false, ["slack-post"]),
      "slack-post",
      true,
      ["slack-post"],
    );
    expect(undone).toEqual({ add: [], remove: [] });
    // Another admin revokes slack-post, the grants refetch, and the admin ticks get-tasks.
    const draft = toggleDraft(undone, "get-tasks", true, []);
    expect(draftChange([], draft)).toEqual({ add: ["get-tasks"], remove: [] });
  });

  test("the grant limit counts the selection", () => {
    const many = Array.from({ length: 64 }, (_, i) => `kv-namespace:ext:n${i}`);
    expect(overGrantLimit(many)).toBe(false);
    expect(
      overGrantLimit(draftSelection(many, toggleDraft(EMPTY_DRAFT, "db-query", true, many))),
    ).toBe(true);
  });
});

describe("versionRunsAs", () => {
  test("a principal installation runs every version as itself, also a legacy one after a rollback", () => {
    expect(versionRunsAs("principal", "legacy")).toBe("itself");
    expect(versionRunsAs("principal", undefined)).toBe("itself");
  });

  test("a legacy installation shows each version's own mode", () => {
    expect(versionRunsAs("legacy", "legacy")).toBe("legacy agent");
    expect(versionRunsAs("legacy", "principal")).toBe("itself");
    expect(versionRunsAs(undefined, undefined)).toBeNull();
  });
});
