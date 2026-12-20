import { describe, expect, test } from "bun:test";
import type { ExtensionInstallResult, ExtensionVersionRuntimeOperations } from "../api/types";
import {
  autoGrantedSentence,
  grantAndActivatePlan,
  grantsApply,
  installGrantsNotice,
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
  grants: { autoGranted?: string[]; autoGrantSkipped?: string | null } = {},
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
    ).toEqual({ staged: true, reason: "No grant allows cancel-task, which its code calls." });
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
      reason:
        "Its code calls db-query without a grant. An admin's activation grants them in the same step.",
    });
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
      reason: "The extension is disabled, so the new version waits. Activate it under Versions.",
    });
  });

  test("an active principal version without its grants warns which calls are denied", () => {
    expect(
      installGrantsNotice(
        installResult(
          { activeVersion: 1, version: 1, identityMode: "principal" },
          ops({ used: ["db-query"], ungranted: ["db-query"], unsupported: ["cancel-task"] }),
        ),
      ),
    ).toEqual({
      staged: false,
      reason:
        "No grant allows cancel-task, which its code calls. Its code calls db-query without a grant. Each call is denied until an admin grants it under Runtime access.",
    });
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
  test("keeps the grants that the version has, because the grant PUT replaces the list", () => {
    expect(
      grantAndActivatePlan({
        operations: ["db-query"],
        granted: ["get-config", "slack-post"],
        ungranted: ["db-query"],
      }),
    ).toEqual({
      operations: ["db-query", "get-config", "slack-post"],
      adds: ["db-query"],
      force: false,
    });
  });

  test("an admin's 409 lists only what no grant allows: grant the ungranted ones, then force", () => {
    expect(
      grantAndActivatePlan({
        operations: ["cancel-task"],
        granted: ["get-config"],
        ungranted: ["db-query"],
      }),
    ).toEqual({ operations: ["db-query", "get-config"], adds: ["db-query"], force: true });
  });

  test("nothing to grant: the plan adds nothing and only a forced activation is left", () => {
    expect(
      grantAndActivatePlan({ operations: ["cancel-task"], granted: ["get-tasks"], ungranted: [] }),
    ).toEqual({ operations: ["get-tasks"], adds: [], force: true });
  });

  test("a 409 from an older API without granted and ungranted lists sends the missing operations", () => {
    expect(grantAndActivatePlan({ operations: ["get-tasks", "db-query"] })).toEqual({
      operations: ["db-query", "get-tasks"],
      adds: ["db-query", "get-tasks"],
      force: false,
    });
  });
});
