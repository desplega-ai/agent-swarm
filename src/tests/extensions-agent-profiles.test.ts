import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  longestAgentContext,
  parseAgentProfile,
  renderForWorker,
  undatedTrackedItem,
} from "@desplega/extensions/agent-profiles";
import { EXTENSION_RUNTIME_OPERATIONS } from "@desplega/extensions/runtime-operations";
import {
  AGENT_PROFILE_FILE_BUDGETS,
  MAX_AGENT_PROFILE_FILE_LENGTH,
} from "@desplega/extensions/schemas";
import { sql } from "@desplega/storage";
import {
  EXTENSION_ASSET_HASH_MARKER,
  upgradeExtensionAssetHashes,
} from "../be/extensions/asset-hash-upgrade";
import { assertCanCopySetupScript } from "../be/resources/agent-profiles";
import { profileRenderContext } from "../be/runtime-pools/db";
import { getStorage } from "../be/storage";
import { buildExtensionCatalog } from "../extensions/catalog-build";
import {
  installExtensionWithAssets,
  stopExtensionRuntime,
  uninstallExtension,
} from "../extensions/lifecycle";
import type { PermissionVerb, RbacPrincipal } from "../rbac";
import { MAX_PROFILE_FILE_LENGTH } from "../utils/constants";
import { validateHeartbeatExpiry } from "../utils/heartbeat-expiry";
import { IDENTITY_FIELD_BUDGETS } from "../utils/identity-field-budget";
import { interpolate } from "../utils/template";
import { postgres, sqlite } from "./resource-test-helpers";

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
  writeFileSync(join(template, "listing.json"), JSON.stringify({ title: "Worker Pack" }));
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

  test("install renders a file as a new worker does, with the longest values", () => {
    const coder = Object.fromEntries(
      readdirSync(CODER_DIR).map((file) => [
        `p/${file}`,
        readFileSync(join(CODER_DIR, file), "utf8"),
      ]),
    );
    const { payload } = parseAgentProfile("p", coder);
    const longest = longestAgentContext(payload);
    // The same fields as the worker context, and a UUID-long ID.
    const worker = profileRenderContext({
      id: crypto.randomUUID(),
      name: "w",
      isLead: false,
      status: "offline",
      role: payload.agentDefaults.role,
      description: payload.description,
      capabilities: payload.agentDefaults.capabilities,
      maxTasks: 100,
    } as Parameters<typeof profileRenderContext>[0]);
    expect(Object.keys(longest).sort()).toEqual(Object.keys(worker).sort());
    expect(longest.id).toHaveLength(worker.id.length);
    expect({ ...longest, id: "", name: "" }).toEqual({ ...worker, id: "", name: "" });
    const cases = [
      ...Object.values(payload.files),
      "",
      "{{agent.name}} {{ agent.name }} {{agent.id}} {{agent.maxTasks}}",
      "{{agent}} {{agent.role}} {{agent.description}} {{agent.capabilities}}",
      "{{task.id}} {{agent.}} {{agent.name.length}} {{agent.missing}} {{}} {{ }}",
      "{{agent.constructor}} {{agent.__proto__}} {{agent.toString}} {{{agent.name}}}",
      "{agent.name} {{agent.name} {{agent.name}}}",
    ];
    for (const text of cases) {
      expect(renderForWorker(text, longest)).toBe(interpolate(text, { agent: longest }).result);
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

// No route edits, renames or detaches an agent profile, so a changed one never leaves its
// extension (`neverUserChanged` in src/be/extensions/assets.ts). The change is made in the
// database here: no route can make it.
for (const engine of [sqlite(), postgres()])
  describe.skipIf(engine.skip)(`a changed agent profile stays managed, on ${engine.name}`, () => {
    const NAME = "worker-pack-coder";
    const coder = () =>
      Object.fromEntries(
        readdirSync(CODER_DIR).map((file) => [
          `profiles/coder/${file}`,
          readFileSync(join(CODER_DIR, file), "utf8"),
        ]),
      );
    const install = (version: string, claudeMd = "# {{agent.name}}\n") =>
      installExtensionWithAssets({
        manifest: {
          name: "worker-pack",
          description: "Worker profiles",
          version,
          runtime: "api",
          assets: { hooks: "hooks.ts", agentProfiles: [{ name: NAME, dir: "profiles/coder" }] },
        },
        files: {
          "hooks.ts": "export default () => {};\n",
          ...coder(),
          "profiles/coder/CLAUDE.md": claudeMd,
        },
        activate: true,
      });
    const profiles = () =>
      getStorage().executor.query<{ id: string; name: string; payload: string }>(
        sql`SELECT id, name, payload FROM agent_profiles ORDER BY name`,
      );
    const owned = async (id: string) =>
      (await getStorage().repos.agentProfiles.findOwnedById(id))?.ownerExtensionName ?? null;
    const edit = (change: ReturnType<typeof sql>) => getStorage().executor.run(change);

    beforeAll(async () => {
      await engine.open();
    }, 60_000);
    afterAll(async () => {
      await stopExtensionRuntime();
      await engine.close();
    });
    beforeEach(async () => {
      await getStorage().executor.run(sql`DELETE FROM extensions`);
      await getStorage().executor.run(sql`DELETE FROM agent_profiles`);
    });

    test("an upgrade overwrites an edit and a rename, and the uninstall deletes an edited profile", async () => {
      const { extension } = await install("1.0.0");
      const [first] = await profiles();
      expect(await owned(first!.id)).toBe("worker-pack");

      // Edited: the upgrade writes the package content, under the same ID.
      await edit(
        sql`UPDATE agent_profiles SET payload = ${'{"edited":true}'} WHERE id = ${first!.id}`,
      );
      const upgraded = await install("2.0.0", "# v2 {{agent.name}}\n");
      expect(upgraded.assets?.updated).toEqual([{ kind: "agent-profile", name: NAME }]);
      const [live] = await profiles();
      expect(live!.id).toBe(first!.id);
      expect(JSON.parse(live!.payload).files.claudeMd).toBe("# v2 {{agent.name}}\n");
      expect(await owned(live!.id)).toBe("worker-pack");

      // Renamed: the stray copy goes, the package one comes back under its name.
      await edit(sql`UPDATE agent_profiles SET name = ${"renamed"} WHERE id = ${first!.id}`);
      await install("3.0.0", "# v3 {{agent.name}}\n");
      const after = await profiles();
      expect(after.map((row) => row.name)).toEqual([NAME]);
      expect(await owned(after[0]!.id)).toBe("worker-pack");

      // The hash conversion keeps an edited profile managed.
      await edit(
        sql`UPDATE agent_profiles SET payload = ${'{"edited":2}'} WHERE id = ${after[0]!.id}`,
      );
      await edit(
        sql`DELETE FROM seed_state WHERE kind = 'maintenance' AND key = ${EXTENSION_ASSET_HASH_MARKER}`,
      );
      expect(await upgradeExtensionAssetHashes()).toBe(true);
      expect(await owned(after[0]!.id)).toBe("worker-pack");

      // Edited and uninstalled: deleted with its extension, not kept as the user's.
      const removed = await uninstallExtension(extension.id);
      expect(removed).toEqual({ deleted: [{ kind: "agent-profile", name: NAME }], detached: [] });
      expect(await profiles()).toEqual([]);
    });
  });
