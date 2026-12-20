import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { undatedTrackedItem } from "@desplega/extensions/agent-profiles";
import { EXTENSION_RUNTIME_OPERATIONS } from "@desplega/extensions/runtime-operations";
import {
  AGENT_PROFILE_FILE_BUDGETS,
  MAX_AGENT_PROFILE_FILE_LENGTH,
} from "@desplega/extensions/schemas";
import { assertCanCopySetupScript } from "../be/resources/agent-profiles";
import { buildExtensionCatalog } from "../extensions/catalog-build";
import type { PermissionVerb, RbacPrincipal } from "../rbac";
import { MAX_PROFILE_FILE_LENGTH } from "../utils/constants";
import { validateHeartbeatExpiry } from "../utils/heartbeat-expiry";
import { IDENTITY_FIELD_BUDGETS } from "../utils/identity-field-budget";

const CODER_DIR = join(import.meta.dir, "../../templates/official/coder");

const MANIFEST = `name: worker-pack
description: Worker profiles
version: 1.0.0
runtime: api
assets:
  hooks: hooks.ts
  agentProfiles:
    - name: worker-pack-coder
      dir: profiles/coder
`;

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/** A catalog directory with one template that ships the official Coder files as a profile. */
function catalogWithProfile(): string {
  root = mkdtempSync(join(tmpdir(), "catalog-profiles-"));
  const template = join(root, "worker-pack");
  mkdirSync(join(template, "profiles"), { recursive: true });
  writeFileSync(join(template, "manifest.yaml"), MANIFEST);
  writeFileSync(join(template, "hooks.ts"), "export default () => {};\n");
  cpSync(CODER_DIR, join(template, "profiles/coder"), { recursive: true });
  return root;
}

describe("buildExtensionCatalog with agent profiles", () => {
  test("embeds the config and only the files it declares", async () => {
    const dir = catalogWithProfile();
    writeFileSync(join(dir, "worker-pack/profiles/coder/notes.md"), "not declared\n");
    const catalog = await buildExtensionCatalog(dir);
    expect(Object.keys(catalog["worker-pack"]!.files).sort()).toEqual([
      "hooks.ts",
      "profiles/coder/CLAUDE.md",
      "profiles/coder/IDENTITY.md",
      "profiles/coder/SOUL.md",
      "profiles/coder/TOOLS.md",
      "profiles/coder/config.json",
      "profiles/coder/start-up.sh",
    ]);
  });

  test("fails on a declared file that does not exist", async () => {
    const dir = catalogWithProfile();
    rmSync(join(dir, "worker-pack/profiles/coder/SOUL.md"));
    await expect(buildExtensionCatalog(dir)).rejects.toThrow(
      'profile file "profiles/coder/SOUL.md" does not exist',
    );
  });
});

// packages/extensions cannot import src/, so it mirrors the rules that worker creation
// enforces. A profile that installs must make workers: these cases keep the copies equal.
describe("the profile rules mirror worker creation", () => {
  test("the file limits equal the worker limits", () => {
    expect(MAX_AGENT_PROFILE_FILE_LENGTH).toBe(MAX_PROFILE_FILE_LENGTH);
    expect(AGENT_PROFILE_FILE_BUDGETS).toEqual(IDENTITY_FIELD_BUDGETS);
  });

  test("the heartbeat rule refuses what a new worker refuses", () => {
    const cases = [
      "",
      "# Heartbeat\nno tracked section\n",
      "## Tracked Items",
      "## Tracked Items\n- **A** DELETE 01-31\n",
      "## Tracked Items\n- **A** delete on 12-01\n- 📌 **B** pinned\n",
      "## Tracked Items\n- **A** follow up\n",
      "## Tracked Items\n1. [ ] **A** follow up\n",
      "## Tracked Items\r\n- **A** later\r\n",
      "## Tracked Items\n### Group\n- **A** DELETE 01-31\n## Next\n- undated, outside\n",
      "# H\n## Tracked Items\n- x DELETE 01-31\n---\n* y\n",
      "## Tracked Items\n- undated\n## Tracked Items\n- **A** DELETE 02-02\n",
      "## Tracked Items\n- **A** DELETE 02-02\n## Tracked Items\n- undated\n",
    ];
    for (const text of cases) {
      const undated = undatedTrackedItem(text);
      let refusal: string | undefined;
      try {
        validateHeartbeatExpiry("", text);
      } catch (error) {
        refusal = (error as Error).message;
      }
      expect({ text, refused: undated !== undefined }).toEqual({
        text,
        refused: refusal !== undefined,
      });
      if (undated !== undefined) expect(refusal).toContain(undated);
    }
  });
});

describe("copying a profile's setup script", () => {
  const allowed = (principal: RbacPrincipal) => {
    try {
      assertCanCopySetupScript(principal, "http");
      return true;
    } catch {
      return false;
    }
  };

  test("only the operator, a Lead and a person with the right pass", () => {
    const rbac = process.env.RBAC_ENABLED;
    try {
      process.env.RBAC_ENABLED = "true";
      expect(allowed({ kind: "operator" })).toBe(true);
      expect(allowed({ kind: "agent", agentId: "lead-1", isLead: true })).toBe(true);
      expect(allowed({ kind: "agent", agentId: "worker-1", isLead: false })).toBe(false);
      expect(
        allowed({
          kind: "extension",
          extensionId: "ext-1",
          version: 1,
          name: "pack",
          operations: [...EXTENSION_RUNTIME_OPERATIONS],
        }),
      ).toBe(false);
      expect(allowed({ kind: "guest" })).toBe(false);
      const user = (verbs: PermissionVerb[], grantsAll = false): RbacPrincipal => ({
        kind: "user",
        userId: "user-1",
        grant: { grantsAll, verbs: new Set(verbs) as Set<PermissionVerb> },
      });
      expect(allowed(user(["agent_profile.read", "runtime_pool.bind"]))).toBe(false);
      expect(allowed(user(["agent.setup-script.write"]))).toBe(true);
      expect(allowed(user([], true))).toBe(true);
      // Without RBAC a person passes, as on PUT /api/agents/{id}/profile.
      process.env.RBAC_ENABLED = "false";
      expect(allowed(user([]))).toBe(true);
      expect(allowed({ kind: "agent", agentId: "worker-1", isLead: false })).toBe(false);
    } finally {
      if (rbac === undefined) delete process.env.RBAC_ENABLED;
      else process.env.RBAC_ENABLED = rbac;
    }
  });
});
