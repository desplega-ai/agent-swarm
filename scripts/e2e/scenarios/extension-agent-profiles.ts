import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { editDbFixture, loadDbFixture, sql } from "../db";
import { type ApiClient, asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { FixtureSut, Scenario } from "../run";
import { callTool, expectToolError } from "./platformb-helpers";

/**
 * Installable agent profiles (extensions stack, step 7). An inline extension ships the real
 * official Coder template as an agent profile. On its own SUT (RBAC, runtime pools and inline
 * installs on):
 *
 * - Install, enable, upgrade, a staged draft, disable and uninstall never create, change or
 *   delete an agent. The profile keeps its ID, and its revision grows only when its content
 *   changes. A disabled extension makes it unavailable.
 * - A viewer and a worker agent cannot read profiles. A person with a custom Agents & runtime
 *   role can, and creates a worker from one, but not with its setup script (403 before the
 *   404 of an unknown profile). An admin can. A page session is refused even when its viewer
 *   holds these rights: page code acts as its agent.
 * - A worker created from a profile copies the selected revision once, rendered for it, with
 *   no setup script by default. It never gets a TEMPLATE_ID. A later upgrade and the uninstall
 *   leave it as it was. Mixed or stale selections, a name with pending imported instructions,
 *   a stored profile that is not valid (422) and invalid or colliding packages (a file over
 *   the worker budget, an undated heartbeat item) change nothing.
 * - Detach refuses an agent profile over HTTP and MCP: it stays managed.
 */

const CODER_DIR = join(import.meta.dir, "../../../templates/official/coder");

const HOOKS = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = () => {};
export default extension;
`;

function coderFiles(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(CODER_DIR).map((file) => [
      `${dir}/${file}`,
      readFileSync(join(CODER_DIR, file), "utf8"),
    ]),
  );
}

type Json = Record<string, unknown>;

const markOf = (nonce: string) => nonce.toLowerCase().replace(/[^a-z0-9]/g, "");
/** A pending file import holds instructions for an agent of this name (seeded in the fixture). */
const pendingNameOf = (mark: string) => `e2e-prof-pending-${mark}`;
/** A stored profile whose payload is not a valid profile (seeded in the fixture). */
const BROKEN_PROFILE_ID = "e2e-broken-agent-profile";

/** The base fixture with a pending import for one agent name and one broken stored profile. */
async function profilesFixture(mark: string) {
  return editDbFixture(
    await loadDbFixture("base-db"),
    `agent-profiles-${mark}`,
    (db) => {
      const now = new Date().toISOString();
      db.run(
        `INSERT INTO import_pending_assignments (sourceId, agentKey, agentName, instructions, instructionsHash, skillKeys, createdAt)
         VALUES (?, ?, ?, ?, ?, '[]', ?)`,
        ["e2e-profile-import", "pending", pendingNameOf(mark), "# Imported\n", "e2e-hash", now],
      );
      db.run(
        `INSERT INTO agent_profiles (id, name, description, payload, revision, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
        [BROKEN_PROFILE_ID, `e2e-broken-${mark}`, "Broken", '{"broken":true}', now, now],
      );
    },
    { migrate: true },
  ).fixture;
}

/** One extension with one agent profile in `profiles/coder`. */
function bundle(
  name: string,
  profileName: string,
  version: string,
  edit: (files: Record<string, string>) => Record<string, string> = (files) => files,
) {
  return {
    manifest: {
      name,
      description: "Agent profile probe",
      version,
      runtime: "api",
      assets: { hooks: "hooks.ts", agentProfiles: [{ name: profileName, dir: "profiles/coder" }] },
    },
    files: edit({ "hooks.ts": HOOKS, ...coderFiles("profiles/coder") }),
  };
}

const withClaude = (text: string) => (files: Record<string, string>) => ({
  ...files,
  "profiles/coder/CLAUDE.md": text,
});

async function userWithRole(api: ApiClient, name: string, role: string) {
  const created = await api("POST", "/api/users", { body: { name } });
  expectStatus(created, [200], `create ${name}`);
  const userId = asString(asRecord(asRecord(created.json).user).id, `${name} id`);
  expectStatus(
    await api("PUT", `/api/users/${userId}/roles`, { body: { roles: [role] } }),
    [200],
    `give ${name} the ${role} role`,
  );
  const minted = await api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
  expectStatus(minted, [200], `mint a token for ${name}`);
  return asString(asRecord(minted.json).plaintext, `${name} token`);
}

async function run(sut: FixtureSut, nonce: string, log: (line: string) => void) {
  const { api, db } = sut;
  const mark = markOf(nonce);
  const name = `e2e-prof-${mark}`;
  const profileName = `${name}-b-coder`;
  const agentCount = () =>
    Number(db.get<{ n: number | string }>(sql`SELECT count(*) AS n FROM agents`)?.n);
  const profiles = async (apiKey?: string) => {
    const listed = await api("GET", "/api/agent-profiles", apiKey ? { apiKey } : {});
    expectStatus(listed, [200], "list agent profiles");
    return asRecords(listed.json, "profiles");
  };
  const profileOf = async () => (await profiles()).find((row) => row.name === profileName);

  // People: one admin stays (the first person is the only admin), a viewer, and a person with
  // a custom Agents & runtime role (runtime_pool.bind and agent_profile.read, no setup script),
  // who can also open pages.
  const adminToken = await userWithRole(api, `Profiles admin ${nonce}`, "admin");
  const viewerToken = await userWithRole(api, `Profiles viewer ${nonce}`, "viewer");
  const roleName = `e2e-profiles-${mark}`;
  expectStatus(
    await api("POST", "/api/rbac/roles", {
      body: { name: roleName, areas: { "agents-runtime": "manage", pages: "view" } },
    }),
    [201],
    "create the Agents & runtime role",
  );
  const runtimeToken = await userWithRole(api, `Profiles runtime ${nonce}`, roleName);
  const worker = await api("POST", "/api/agents", {
    body: { name: `e2e-prof-worker-${mark}`, role: "worker" },
  });
  expectStatus(worker, [201], "register a worker agent");
  const workerId = asString(asRecord(worker.json).id, "worker id");
  const lead = await api("POST", "/api/agents", {
    body: { name: `e2e-prof-lead-${mark}`, isLead: true },
  });
  expectStatus(lead, [201], "register a lead agent");
  const leadId = asString(asRecord(lead.json).id, "lead id");
  const before = agentCount();

  // ---------------------------------------------------------------- install
  const installed = await api("POST", "/api/extensions/install", {
    body: bundle(name, profileName, "1.0.0"),
  });
  expectStatus(installed, [200], "install version 1");
  const extensionId = asString(asRecord(asRecord(installed.json).extension).id, "extension id");
  expect(
    JSON.stringify(asRecord(asRecord(installed.json).assets).created) ===
      JSON.stringify([{ kind: "agent-profile", name: profileName }]),
    `install result: ${JSON.stringify(asRecord(installed.json).assets)}`,
  );
  let profile = await profileOf();
  expect(profile, "the installed profile is listed");
  const profileId = asString(profile.id, "profile id");
  expect(
    profile.revision === 1 &&
      profile.available === false &&
      profile.hasSetupScript === true &&
      asRecord(profile.managedBy).extensionName === name &&
      !("files" in profile),
    `summary of a disabled install: ${JSON.stringify(profile)}`,
  );
  const detail = await api("GET", `/api/agent-profiles/${profileId}`);
  expectStatus(detail, [200], "preview the profile");
  const preview = asRecord(detail.json);
  const files = asRecord(preview.files);
  expect(
    preview.sourceTemplateName === "coder" &&
      JSON.stringify(preview.agentDefaults) ===
        JSON.stringify({
          role: "worker",
          capabilities: ["implementation", "typescript", "git", "testing"],
          maxTasks: 3,
        }) &&
      files.claudeMd === readFileSync(join(CODER_DIR, "CLAUDE.md"), "utf8") &&
      files.heartbeatMd === "" &&
      files.setupScript === readFileSync(join(CODER_DIR, "start-up.sh"), "utf8"),
    `profile preview: ${JSON.stringify({ ...preview, files: Object.keys(files) })}`,
  );
  expectStatus(await api("GET", "/api/agent-profiles/missing"), [404], "unknown profile");
  expect(agentCount() === before, "installing a profile created an agent");

  // ---------------------------------------------------------------- who reads
  expectStatus(
    await api("GET", "/api/agent-profiles", { apiKey: viewerToken }),
    [403],
    "a viewer lists profiles",
  );
  expectStatus(
    await api("GET", `/api/agent-profiles/${profileId}`, { agentId: workerId }),
    [403],
    "a worker agent previews a profile",
  );
  expect(
    (await profiles(runtimeToken)).some((row) => row.id === profileId),
    "the Agents & runtime role cannot list profiles",
  );

  // ---------------------------------------------------------------- a pool to create workers in
  const controller = await api("POST", "/api/runtime-controllers", {
    body: { name: `e2e-prof-controller-${mark}`, kind: "docker", placement: "remote" },
  });
  expectStatus(controller, [200], "create a controller");
  const controllerId = asString(asRecord(asRecord(controller.json).controller).id, "controller");
  const pool = await api("POST", "/api/runtime-pools", {
    body: {
      name: `e2e-prof-pool-${mark}`,
      kind: "docker",
      placements: [controllerId],
      image: "e2e-api-only",
      delivery: "push",
      lifecycle: "per-task",
      maxRuntimes: 1,
    },
  });
  expectStatus(pool, [200], "create a pool");
  const poolId = asString(asRecord(asRecord(pool.json).pool).id, "pool id");
  const create = (body: Json, apiKey?: string) =>
    api("POST", `/api/runtime-pools/${poolId}/agents`, { body, ...(apiKey ? { apiKey } : {}) });
  const selection = (revision: number, extra: Json = {}) => ({
    id: profileId,
    revision,
    ...extra,
  });
  const agentNamed = (agentName: string) =>
    db.get<{ id: string }>(sql`SELECT id FROM agents WHERE name = ${agentName}`);

  // A disabled extension makes the profile unavailable.
  expectStatus(
    await create({ name: `e2e-prof-off-${mark}`, agentProfile: selection(1) }),
    [409],
    "create from a disabled extension's profile",
  );
  expectStatus(await api("POST", `/api/extensions/${extensionId}/enable`), [200], "enable");
  profile = await profileOf();
  expect(profile?.available === true, `enabled profile: ${JSON.stringify(profile)}`);
  expect(agentCount() === before, "enabling a profile created an agent");

  // Refusals change nothing.
  const refused = `e2e-prof-refused-${mark}`;
  for (const [body, status, label] of [
    [{ agentProfile: selection(1), templateId: "official/coder" }, 400, "profile and template"],
    [{ agentProfile: selection(1), isLead: true }, 400, "profile and Lead status"],
    [{ agentProfile: selection(2) }, 409, "a revision that is not current"],
    [{ agentProfile: { id: "missing", revision: 1 } }, 404, "an unknown profile"],
  ] as const) {
    expectStatus(await create({ name: refused, ...body }), [status], label);
  }
  expectStatus(
    await create({ name: refused, agentProfile: selection(1) }, viewerToken),
    [403],
    "a viewer creates a worker from a profile",
  );
  expectStatus(
    await create(
      { name: refused, agentProfile: selection(1, { includeSetupScript: true }) },
      runtimeToken,
    ),
    [403],
    "the Agents & runtime role copies a setup script",
  );
  // The setup-script right is checked before the profile is read: 403, not 404.
  expectStatus(
    await create(
      { name: refused, agentProfile: { id: "missing", revision: 1, includeSetupScript: true } },
      runtimeToken,
    ),
    [403],
    "the Agents & runtime role copies the setup script of an unknown profile",
  );
  expect(!agentNamed(refused), "a refused creation left an agent");

  // A pending file import holds instructions for this name: the profile copy would replace them.
  const pendingName = pendingNameOf(mark);
  const pending = await create({ name: pendingName, agentProfile: selection(1) });
  expectStatus(pending, [409], "create from a profile under a name with pending instructions");
  expect(
    String(asRecord(pending.json).error).includes("e2e-profile-import") && !agentNamed(pendingName),
    `pending import refusal: ${JSON.stringify(pending.json)}`,
  );

  // A stored profile that is not valid answers 422 on the preview and on worker creation.
  const broken = (await profiles()).find((row) => row.id === BROKEN_PROFILE_ID);
  expect(
    broken?.available === false && broken.hasSetupScript === false && !("managedBy" in broken),
    `broken profile summary: ${JSON.stringify(broken)}`,
  );
  expectStatus(
    await api("GET", `/api/agent-profiles/${BROKEN_PROFILE_ID}`),
    [422],
    "preview a broken profile",
  );
  const brokenName = `e2e-prof-broken-${mark}`;
  expectStatus(
    await create({ name: brokenName, agentProfile: { id: BROKEN_PROFILE_ID, revision: 1 } }),
    [422],
    "create from a broken profile",
  );
  expect(!agentNamed(brokenName), "a broken profile created an agent");

  // Detach refuses a profile, over HTTP and MCP. It stays managed.
  const detach = await api("POST", `/api/assets/agent-profile/${profileId}/detach`);
  expectStatus(detach, [400], "detach an agent profile");
  expect(
    String(asRecord(detach.json).error).includes("cannot be detached"),
    `detach refusal: ${JSON.stringify(detach.json)}`,
  );
  const leadConn = await sut.connectMcp(leadId);
  try {
    expectToolError(
      await callTool(leadConn, "extension-asset-detach", { kind: "agent-profile", id: profileId }),
      "cannot be detached",
      "MCP detach of an agent profile",
    );
  } finally {
    await leadConn.close();
  }
  expect(
    asRecord((await profileOf())?.managedBy).state === "managed",
    "a refused detach changed the profile",
  );

  // ---------------------------------------------------------------- create workers
  const fromProfile = `e2e-prof-one-${mark}`;
  // A page session opened by the Agents & runtime person is refused: page code acts as its
  // agent, not as its viewer. The same request with the person's token passes below.
  const page = await api("POST", "/api/pages", {
    agentId: workerId,
    body: {
      slug: `e2e-prof-page-${mark}`,
      title: "Profile page",
      body: "<p>hi</p>",
      contentType: "text/html",
      authMode: "authed",
    },
  });
  expectStatus(page, [201], "a worker creates a page");
  const pageId = asString(asRecord(page.json).id, "page id");
  const launch = await api("POST", `/api/pages/${pageId}/launch`, { apiKey: runtimeToken });
  expectStatus(launch, [204], "the Agents & runtime person opens the page");
  const cookie =
    (launch.headers.getSetCookie?.()[0] ?? launch.headers.get("set-cookie") ?? "").split(";")[0] ??
    "";
  const fromPage = await api("POST", `/@swarm/api/runtime-pools/${poolId}/agents`, {
    apiKey: null,
    headers: { Cookie: cookie, "X-Swarm-Page-Id": pageId },
    body: { name: fromProfile, agentProfile: selection(1) },
  });
  expectStatus(fromPage, [403], "a page session creates a worker from a profile");
  expect(
    String(asRecord(fromPage.json).error).includes("A page cannot create a worker") &&
      !agentNamed(fromProfile),
    `page session refusal: ${JSON.stringify(fromPage.json)}`,
  );
  // The profile reads are refused for a page session too. The person's token reads them above.
  for (const path of ["/@swarm/api/agent-profiles", `/@swarm/api/agent-profiles/${profileId}`]) {
    const read = await api("GET", path, {
      apiKey: null,
      headers: { Cookie: cookie, "X-Swarm-Page-Id": pageId },
    });
    expectStatus(read, [403], `a page session reads ${path}`);
    expect(
      String(asRecord(read.json).error).includes("A page cannot read agent profiles") &&
        Object.keys(asRecord(read.json)).length === 1,
      `page session read refusal: ${JSON.stringify(read.json)}`,
    );
  }
  const first = await create({ name: fromProfile, agentProfile: selection(1) }, runtimeToken);
  expectStatus(first, [200], "create a worker from the profile");
  const firstId = asString(asRecord(asRecord(first.json).agent).id, "first worker id");
  const readAgent = async (id: string) => {
    const read = await api("GET", `/api/agents/${id}`);
    expectStatus(read, [200], `read agent ${id}`);
    return asRecord(read.json);
  };
  const firstAgent = await readAgent(firstId);
  expect(
    firstAgent.role === "worker" &&
      JSON.stringify(firstAgent.capabilities) ===
        JSON.stringify(["implementation", "typescript", "git", "testing"]) &&
      firstAgent.maxTasks === 3 &&
      firstAgent.isLead === false &&
      firstAgent.sourceAgentProfileId === profileId &&
      firstAgent.sourceAgentProfileRevision === 1 &&
      String(firstAgent.claudeMd).startsWith(`# ${fromProfile} `) &&
      !String(firstAgent.soulMd).includes("{{") &&
      !firstAgent.setupScript &&
      !firstAgent.heartbeatMd,
    `worker copied from the profile: ${JSON.stringify({ ...firstAgent, claudeMd: String(firstAgent.claudeMd).slice(0, 60), soulMd: undefined, identityMd: undefined, toolsMd: undefined })}`,
  );
  const withSetup = await create(
    {
      name: `e2e-prof-setup-${mark}`,
      maxTasks: 1,
      agentProfile: selection(1, { includeSetupScript: true }),
    },
    adminToken,
  );
  expectStatus(withSetup, [200], "an admin copies the setup script");
  const setupAgent = await readAgent(
    asString(asRecord(asRecord(withSetup.json).agent).id, "setup worker id"),
  );
  expect(
    setupAgent.maxTasks === 1 &&
      setupAgent.setupScript === readFileSync(join(CODER_DIR, "start-up.sh"), "utf8"),
    `explicit maxTasks and the setup script: ${JSON.stringify({ maxTasks: setupAgent.maxTasks, setup: Boolean(setupAgent.setupScript) })}`,
  );

  // A worker from a profile never gets a template; another pool worker still does.
  const template = await api("PUT", "/api/config", {
    body: { scope: "global", key: "TEMPLATE_ID", value: "official/coder", isSecret: false },
  });
  expectStatus(template, [200, 201], "set a global TEMPLATE_ID");
  const plain = await create({ name: `e2e-prof-plain-${mark}` });
  expectStatus(plain, [200], "create a worker without a profile");
  const plainId = asString(asRecord(asRecord(plain.json).agent).id, "plain worker id");
  const templateOf = async (agentId: string) => {
    const resolved = await api("GET", `/api/config/resolved?agentId=${agentId}`);
    expectStatus(resolved, [200], `resolved config of ${agentId}`);
    return asRecords(resolved.json, "configs").find((row) => row.key === "TEMPLATE_ID")?.value;
  };
  expect((await templateOf(plainId)) === "official/coder", "a plain worker lost its template");
  expect((await templateOf(firstId)) === undefined, "a profile worker got a template");
  expectStatus(
    await api("DELETE", `/api/config/${asString(asRecord(template.json).id, "config id")}`),
    [200, 204],
    "remove the global TEMPLATE_ID",
  );

  // ---------------------------------------------------------------- upgrade and drafts
  const upgraded = await api("POST", "/api/extensions/install", {
    body: bundle(name, profileName, "2.0.0", withClaude("# {{agent.name}} v2\n")),
  });
  expectStatus(upgraded, [200], "upgrade to version 2");
  profile = await profileOf();
  expect(
    profile?.id === profileId && profile.revision === 2 && profile.available === true,
    `profile after the upgrade: ${JSON.stringify(profile)}`,
  );
  expect(
    (await readAgent(firstId)).claudeMd === firstAgent.claudeMd,
    "the upgrade changed a worker made from revision 1",
  );
  expectStatus(
    await create({ name: `e2e-prof-stale-${mark}`, agentProfile: selection(1) }),
    [409],
    "create from revision 1 after the upgrade",
  );
  const second = await create({ name: `e2e-prof-two-${mark}`, agentProfile: selection(2) });
  expectStatus(second, [200], "create a worker from revision 2");
  const secondId = asString(asRecord(asRecord(second.json).agent).id, "second worker id");
  expect(
    (await readAgent(secondId)).claudeMd === `# e2e-prof-two-${mark} v2\n`,
    "the new worker did not get revision 2",
  );

  // Installing over a disabled extension stores a draft: the profile keeps its revision.
  expectStatus(await api("POST", `/api/extensions/${extensionId}/disable`), [200], "disable");
  expect((await profileOf())?.available === false, "a disabled extension's profile is available");
  const staged = await api("POST", "/api/extensions/install", {
    body: bundle(name, profileName, "3.0.0", withClaude("# v3\n")),
  });
  expectStatus(staged, [200], "stage version 3");
  expect(
    asRecord(asRecord(staged.json).extension).activeVersion === 2 &&
      (await profileOf())?.revision === 2,
    `a staged draft changed the profile: ${JSON.stringify(await profileOf())}`,
  );
  expectStatus(
    await api("POST", `/api/extensions/${extensionId}/activate-version`, {
      body: { version: 3 },
    }),
    [200],
    "activate version 3",
  );
  expect((await profileOf())?.revision === 3, "activating version 3 kept revision 2");
  // Same content again: no new revision.
  expectStatus(
    await api("POST", `/api/extensions/${extensionId}/activate-version`, {
      body: { version: 3 },
    }),
    [200],
    "activate version 3 again",
  );
  expect((await profileOf())?.revision === 3, "the same content made a new revision");
  expectStatus(await api("POST", `/api/extensions/${extensionId}/enable`), [200], "enable again");
  expect(agentCount() === before + 4, `upgrades changed the agents: ${agentCount() - before}`);

  // ---------------------------------------------------------------- invalid and colliding packages
  const invalid = [
    bundle(`${name}-bad`, `${name}-bad-coder`, "1.0.0", (all) => {
      const { "profiles/coder/SOUL.md": _soul, ...rest } = all;
      return rest;
    }),
    bundle(`${name}-bad`, `${name}-bad-coder`, "1.0.0", (all) => ({
      ...all,
      "profiles/coder/notes.md": "not declared",
    })),
    bundle(`${name}-bad`, `${name}-bad-coder`, "1.0.0", (all) => ({
      ...all,
      "profiles/coder/config.json": all["profiles/coder/config.json"]!.replace(
        '"role": "worker"',
        '"role": "lead"',
      ),
    })),
    // Another extension whose prefix covers the installed profile's name.
    bundle(`${name}-b`, profileName, "1.0.0"),
    // Files that every worker created from the profile would refuse.
    bundle(`${name}-bad`, `${name}-bad-coder`, "1.0.0", (all) => ({
      ...all,
      "profiles/coder/SOUL.md": "s".repeat(10_001),
    })),
    bundle(`${name}-bad`, `${name}-bad-coder`, "1.0.0", (all) => ({
      ...all,
      "profiles/coder/config.json": JSON.stringify({
        ...JSON.parse(all["profiles/coder/config.json"]!),
        files: { ...JSON.parse(all["profiles/coder/config.json"]!).files, heartbeatMd: "HB.md" },
      }),
      "profiles/coder/HB.md": "## Tracked Items\n- **Follow up** with no date\n",
    })),
  ];
  // The refusal names the rule of the last two packages.
  const reasons: Record<number, string> = {
    [invalid.length - 2]: "at most 10000 characters",
    [invalid.length - 1]: "DELETE <MM-DD>",
  };
  for (const [index, body] of invalid.entries()) {
    const response = await api("POST", "/api/extensions/install", { body });
    expectStatus(response, [400], `invalid package ${index}`);
    const reason = reasons[index];
    expect(
      !reason || JSON.stringify(response.json).includes(reason),
      `invalid package ${index}: ${JSON.stringify(response.json).slice(0, 400)}`,
    );
  }
  expect(
    !db.get(sql`SELECT id FROM extensions WHERE name IN (${`${name}-bad`}, ${`${name}-b`})`),
    "an invalid package was installed",
  );
  expect(
    (await profiles()).filter((row) => String(row.name).startsWith(name)).length === 1,
    "an invalid package wrote a profile",
  );

  // ---------------------------------------------------------------- uninstall
  expectStatus(await api("POST", `/api/extensions/${extensionId}/disable`), [200], "disable");
  const removed = await api("DELETE", `/api/extensions/${extensionId}`);
  expectStatus(removed, [200], "uninstall");
  expect(
    JSON.stringify(asRecord(asRecord(removed.json).assets).deleted) ===
      JSON.stringify([{ kind: "agent-profile", name: profileName }]),
    `uninstall result: ${JSON.stringify(removed.json)}`,
  );
  expectStatus(await api("GET", `/api/agent-profiles/${profileId}`), [404], "removed profile");
  const kept = await readAgent(firstId);
  expect(
    kept.claudeMd === firstAgent.claudeMd &&
      kept.sourceAgentProfileId === profileId &&
      kept.sourceAgentProfileRevision === 1 &&
      (await readAgent(secondId)).claudeMd === `# e2e-prof-two-${mark} v2\n`,
    "the uninstall changed a worker made from the profile",
  );
  expect(agentCount() === before + 4, "the uninstall removed an agent");
  log("extension-agent-profiles: profiles install inert and copy once into new workers");
}

export const extensionAgentProfiles: Scenario = {
  name: "extension-agent-profiles",
  order: 668,
  async run(ctx) {
    const sut = await ctx.startFixtureSut(await profilesFixture(markOf(ctx.nonce)), {
      RBAC_ENABLED: "true",
      RUNTIME_POOLS_ENABLED: "true",
      EXTENSION_ALLOW_INLINE_INSTALL: "true",
    });
    try {
      await run(sut, ctx.nonce, ctx.log);
    } finally {
      await sut.stop();
    }
  },
};
