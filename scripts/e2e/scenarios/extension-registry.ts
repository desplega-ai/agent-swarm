import { bundleContentHash } from "@desplega/extensions/hashes";
import { ExtensionManifestSchema } from "@desplega/extensions/schemas";
import { sql } from "../db";
import { type ApiOptions, asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { adminToken } from "./extension-helpers";
import {
  callTool,
  expectToolOk,
  jsonResponse,
  type MockRequest,
  startMockServer,
} from "./platform-helpers";
import { Cleanup, registerLead, registerWorker } from "./platformb-helpers";

/**
 * The remote extension registry, against a local stand-in: an admin lists it, reviews one
 * extension and installs exactly the content reviewed. Everyone else is refused with the
 * marketplace link, and a registry that is down or off never breaks the built-in catalog.
 * The SSRF guard allows loopback only because the SUT runs with NODE_ENV=test.
 */

function release(name: string, version: string, prompt?: string, script?: string) {
  const manifest = ExtensionManifestSchema.parse({
    name,
    description: "Registry probe",
    version,
    runtime: "api",
    ...(prompt || script
      ? {
          setup: {
            ...(script ? { script: { name: script, args: { days: 7 } } } : {}),
            ...(prompt ? { task: "prompts/setup.md" } : {}),
          },
        }
      : {}),
    assets: {
      hooks: "hooks.ts",
      ...(script
        ? { scripts: [{ name: script, file: "scripts/prepare.ts", description: "Prepare" }] }
        : {}),
    },
  });
  const files: Record<string, string> = {
    "hooks.ts": `import type { SwarmExtension } from "swarm-extension";

// Release ${version}
const extension: SwarmExtension = (api) => {
  api.on("post.task.created", async (event, ctx) => {
    // Never true: the call is here so that the extension uses a granted operation.
    if (event.task.id === "none") await ctx.swarm.task_send({ task: "never sent" });
  });
};

export default extension;
`,
    ...(prompt ? { "prompts/setup.md": prompt } : {}),
    ...(script ? { "scripts/prepare.ts": "export default async () => ({});\n" } : {}),
  };
  return { manifest, files, contentHash: bundleContentHash(manifest, files) };
}

type Release = ReturnType<typeof release>;

const summary = ({ manifest, contentHash }: Release) => ({
  name: manifest.name,
  title: "Registry probe",
  description: manifest.description,
  version: manifest.version,
  publisher: "Desplega",
  verified: true,
  // Not true: the swarm must not take the origin from the answer.
  source: "catalog",
  pricing: { kind: "free" },
  needs: [],
  events: ["post.task.created"],
  operations: ["send-task"],
  assets: [],
  contentHash,
  updatedAt: "2026-12-21T19:00:00Z",
});

export const extensionRegistry: Scenario = {
  name: "extension-registry",
  order: 170.78,
  async run(ctx) {
    const name = `e2e-registry-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
    const v1 = release(name, "1.0.0");
    const v2 = release(name, "1.1.0");
    const withSetup = release(name, "1.2.0", "<b>Ask</b> a person for the list.\n");
    const script = `${name}-prepare`;
    const onlyScript = release(name, "1.3.0", undefined, script);
    const both = release(name, "1.4.0", "Ask a person for the list.\n", script);
    let latest = v1;
    let answer: ((request: MockRequest) => Response) | null = null;
    const registry = startMockServer((request) => {
      if (answer) return answer(request);
      if (request.path === "/v1/extensions") {
        const shipped = release("task-digest", "9.0.0");
        return jsonResponse({ extensions: [summary(latest), summary(shipped)] });
      }
      if (request.path === `/v1/extensions/${name}`) {
        return jsonResponse({
          ...summary(latest),
          manifest: latest.manifest,
          readme: "# Probe",
          versions: [
            { version: "1.0.0", contentHash: v1.contentHash, publishedAt: "2026-12-21T19:00:00Z" },
          ],
        });
      }
      const asked = [v1, v2, withSetup, onlyScript, both].find(
        ({ manifest }) => request.path === `/v1/extensions/${name}/versions/${manifest.version}`,
      );
      return asked ? jsonResponse(asked) : jsonResponse({ error: "not found" }, 404);
    });

    const cleanup = new Cleanup();
    await cleanup.around(async () => {
      cleanup.add("stop the registry", async () => registry.stop());
      const admin = await adminToken(ctx.api, `${name}-admin`);
      // People cannot be deleted: leave the extra admin without admin rights.
      cleanup.add("demote the admin", () =>
        ctx.api("PUT", `/api/users/${admin.userId}/roles`, { body: { roles: ["viewer"] } }),
      );
      const asAdmin = { apiKey: admin.token };
      const leadId = await registerLead(ctx, `${name}-lead`);

      // Only a person may choose where extension code comes from.
      const config = (value: string, key = "EXTENSION_REGISTRY_URL") => ({
        scope: "global",
        key,
        value,
      });
      expectStatus(
        await ctx.api("PUT", "/api/config", { agentId: leadId, body: config(registry.origin) }),
        [403],
        "a Lead changes the registry URL",
      );
      const configIds = new Set<string>();
      const setConfig = async (value: string, key?: string) => {
        const body = config(value, key);
        const stored = await ctx.api("PUT", "/api/config", { ...asAdmin, body });
        expectStatus(stored, [200, 201], `an admin sets ${body.key}`);
        configIds.add(asString(asRecord(stored.json).id, "config id"));
        expectStatus(await ctx.api("POST", "/api/config/reload", { body: {} }), [200], "reload");
      };
      const setRegistry = (value: string) => setConfig(value);
      const setMarketplace = (value: string) => setConfig(value, "AS_FF_MARKETPLACE");
      cleanup.add("delete the configuration", async () => {
        for (const id of configIds) await ctx.api("DELETE", `/api/config/${id}`, asAdmin);
        await ctx.api("POST", "/api/config/reload", { body: {} });
      });
      await setRegistry(`${registry.origin}/`);

      const list = async (query = "") => {
        const response = await ctx.api("GET", `/api/extensions/registry${query}`);
        expectStatus(response, [200], `list the registry${query}`);
        const body = asRecord(response.json);
        return { ...body, extensions: asRecords(body, "extensions") } as Record<string, unknown> & {
          extensions: Record<string, unknown>[];
        };
      };

      /** What `extension-search` tells an agent, by extension name. */
      const search = async (agentId: string, args: Record<string, unknown>) => {
        const connection = await ctx.connectMcp(agentId);
        try {
          const { data, text } = expectToolOk(
            await callTool(connection, "extension-search", args),
            `extension-search ${JSON.stringify(args)}`,
          );
          const found = asRecords(data, "extensions");
          return {
            text,
            registry: data.registry,
            find: (n: string) => found.find((e) => e.name === n),
          };
        } finally {
          await connection.close();
        }
      };
      const workerId = await registerWorker(ctx, `${name}-worker`);

      // ── The marketplace page is off, then on, with no restart ────────────────
      const hasDiscoverySkill = async () => {
        const response = await ctx.api("GET", `/api/agents/${leadId}/skills`);
        expectStatus(response, [200], "skills of the Lead");
        return asRecords(response.json, "skills").some((s) => s.name === "extension-discovery");
      };
      const expectMarketplaceOff = async (label: string) => {
        const asked = registry.requests.length;
        const found = await search(leadId, { query: "task digest" });
        const digest = asRecord(found.find("task-digest"));
        expect(
          digest.source === "built-in" &&
            !("link" in digest) &&
            found.find(name) === undefined &&
            registry.requests.length === asked &&
            found.text.includes(
              "The marketplace page is turned off on this swarm: an admin installs extensions in Settings, Extensions.",
            ),
          `${label}: extension-search must give built-in results with no link: ${found.text}`,
        );
        expect(!(await hasDiscoverySkill()), `${label}: the skill must not be listed`);
      };
      await expectMarketplaceOff("no flag");
      await setMarketplace("true");
      expect(await hasDiscoverySkill(), "marketplace on: the skill must be listed");

      // ── List and detail ──────────────────────────────────────────────────────
      const listed = await list("?q=prob&category=Reporting&limit=5");
      const [item] = listed.extensions;
      expect(
        listed.status === "ok" &&
          listed.extensions.length === 1 &&
          item?.name === name &&
          item.installed === null &&
          item.updateAvailable === false &&
          asRecord(item.listing).source === "registry" &&
          asRecord(item.listing).contentHash === v1.contentHash,
        `the list must hold the one installable extension: ${JSON.stringify(listed)}`,
      );
      const asked = registry.requests.at(-1);
      expect(
        asked?.query.toString() === "q=prob&category=Reporting&limit=5" &&
          !asked.headers.has("authorization"),
        `the search goes to the registry with no credential: ${asked?.query}`,
      );
      for (const agentId of [leadId, workerId]) {
        const { registry: status, find } = await search(agentId, { query: "probe" });
        const { link, ...hit } = asRecord(find(name));
        expect(
          status === "ok" &&
            hit.source === "registry" &&
            hit.installed === false &&
            JSON.stringify(hit.mayDo).includes("Ask any agent") &&
            /^https?:\/\/[^/]+\/marketplace\//.test(String(link)) &&
            String(link).endsWith(`/marketplace/${name}`),
          `extension-search must give the registry extension and its link: ${JSON.stringify(hit)} ${link}`,
        );
      }
      const digest = (await search(workerId, { query: "task digest" })).find("task-digest");
      expect(
        digest?.source === "built-in",
        `the shipped extension wins: ${JSON.stringify(digest)}`,
      );
      const detail = await ctx.api("GET", `/api/extensions/registry/${name}`);
      expectStatus(detail, [200], "registry extension detail");
      expect(
        asRecord(detail.json).readme === "# Probe" &&
          asRecords(detail.json, "versions").length === 1 &&
          asRecord(asRecord(detail.json).manifest).name === name,
        `the detail holds the manifest, README and versions: ${detail.text.slice(0, 300)}`,
      );

      // ── The setup prompt, before any install ─────────────────────────────────
      const setupOf = async () => {
        const asked = registry.requests.length;
        const response = await ctx.api("GET", `/api/extensions/registry/${name}`);
        expectStatus(response, [200], "registry detail with a setup");
        return `${JSON.stringify(asRecord(response.json).setup)} in ${registry.requests.length - asked}`;
      };
      const expectSetup = async (expected: string, label: string) => {
        const shown = await setupOf();
        expect(shown === expected, `${label}: ${shown}`);
      };
      await expectSetup("null in 1", "no setup: nothing to show, and no request for the files");
      const prompt = withSetup.files["prompts/setup.md"];
      latest = withSetup;
      await expectSetup(`${JSON.stringify({ task: prompt })} in 2`, "the prompt of the version");
      withSetup.files["prompts/setup.md"] = "Other text than the hash covers.";
      await expectSetup('{"task":null} in 2', "content of another hash is not shown");
      const shownScript = `"script":${JSON.stringify({ name: script })}`;
      latest = onlyScript;
      await expectSetup(`{${shownScript}} in 1`, "only a script: no task, no request for files");
      latest = both;
      const bothPrompt = JSON.stringify(both.files["prompts/setup.md"]);
      await expectSetup(`{${shownScript},"task":${bothPrompt}} in 2`, "the script and the prompt");
      both.files["prompts/setup.md"] = "Other text than the hash covers.";
      await expectSetup(`{${shownScript},"task":null} in 2`, "the script without its prompt");
      latest = v1;

      for (const missing of [`${name}-missing`, "task-digest"]) {
        expectStatus(
          await ctx.api("GET", `/api/extensions/registry/${missing}`),
          [404],
          `registry detail of ${missing}`,
        );
      }

      // The files of one version, for any caller of the detail route: only the content listed.
      const read = (version: string, contentHash = v1.contentHash, extension = name) =>
        ctx.api(
          "GET",
          `/api/extensions/registry/${extension}/versions/${version}?contentHash=${contentHash}`,
        );
      const content = await read("1.0.0");
      expectStatus(content, [200], "files of a registry version");
      expect(
        asRecord(asRecord(content.json).files)["hooks.ts"] === v1.files["hooks.ts"] &&
          asRecord(asRecord(content.json).manifest).version === "1.0.0",
        `the version holds its manifest and files: ${content.text.slice(0, 300)}`,
      );
      expectStatus(await read("3.0.0"), [404], "files of an unknown version");
      answer = () => jsonResponse({ ...v1, files: { "hooks.ts": "export default () => {};\n" } });
      const changed = await read("1.0.0");
      answer = null;
      const askedBefore = registry.requests.length;
      const shippedFiles = await read("9.0.0", v1.contentHash, "task-digest");
      for (const [response, error] of [
        [changed, "registry_content_mismatch"],
        [await read("1.0.0", v2.contentHash), "registry_content_mismatch"],
        [shippedFiles, "registry_name_reserved"],
      ] as const) {
        expectStatus(response, [409], `files refused with ${error}`);
        expect(asRecord(response.json).error === error, `expected ${error}: ${response.text}`);
      }
      expect(
        registry.requests.length === askedBefore + 1,
        "the name of a shipped extension must not reach the registry",
      );

      // ── Everyone but an admin is refused, before the registry is asked ───────
      const install = (
        { manifest, contentHash }: Release,
        options: ApiOptions = asAdmin,
        path = "/api/extensions/install",
      ) =>
        ctx.api("POST", path, {
          ...options,
          body: { registry: { name: manifest.name, version: manifest.version, contentHash } },
        });
      const rows = () =>
        ctx.db.query(sql`SELECT source, version FROM extensions WHERE name = ${name}`);
      const link = `/marketplace/${name}`;

      const viewer = await ctx.api("POST", "/api/users", { body: { name: `${name}-viewer` } });
      expectStatus(viewer, [200], "create a viewer");
      const viewerId = asString(asRecord(asRecord(viewer.json).user).id, "viewer id");
      await ctx.api("PUT", `/api/users/${viewerId}/roles`, { body: { roles: ["viewer"] } });
      const minted = await ctx.api("POST", `/api/users/${viewerId}/mcp-tokens`, { body: {} });
      const viewerToken = asString(asRecord(minted.json).plaintext, "viewer token");

      const requested = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `Install ${name}`,
          agentId: leadId,
          routingReason: "human_pinned",
          requestedByUserId: admin.userId,
        },
      });
      expectStatus(requested, [201], "an admin asks the Lead for the install");
      const taskId = asString(asRecord(requested.json).id, "task id");
      cleanup.add("cancel the task", () => ctx.api("POST", `/api/tasks/${taskId}/cancel`));

      const page = await ctx.api("POST", "/api/pages", {
        agentId: leadId,
        body: {
          slug: name,
          title: "Agent page",
          body: "<p>hi</p>",
          contentType: "text/html",
          authMode: "authed",
        },
      });
      expectStatus(page, [201], "the Lead publishes a page");
      const pageId = asString(asRecord(page.json).id, "page id");
      cleanup.add("delete the page", () =>
        ctx.api("DELETE", `/api/pages/${pageId}`, { agentId: leadId }),
      );
      const launch = await ctx.api("POST", `/api/pages/${pageId}/launch`, asAdmin);
      expectStatus(launch, [204], "the admin opens the page");
      const cookie = (launch.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

      const before = registry.requests.length;
      const refusals: Record<string, Awaited<ReturnType<typeof install>>> = {
        "the Lead": await install(v1, { agentId: leadId }),
        "the Lead in a task of an admin": await install(v1, {
          agentId: leadId,
          headers: { "X-Source-Task-ID": taskId },
        }),
        "the shared key": await install(v1, {}),
        "the shared key as a picked viewer": await install(v1, {
          headers: { "X-Swarm-User-Id": viewerId },
        }),
        "the Lead that names an admin": await install(v1, {
          agentId: leadId,
          headers: { "X-Swarm-User-Id": admin.userId },
        }),
        "a page that an admin opened": await install(
          v1,
          { apiKey: null, headers: { Cookie: cookie, "X-Swarm-Page-Id": pageId } },
          "/@swarm/api/extensions/install",
        ),
      };
      // RBAC refuses a person without `extension.write` before the route reads the body: no link.
      expectStatus(await install(v1, { apiKey: viewerToken }), [403], "a viewer installs");
      for (const [who, response] of Object.entries(refusals)) {
        expectStatus(response, [403], `${who} installs from the registry`);
        const { error, message } = asRecord(response.json);
        expect(
          error === "registry_install_requires_admin" &&
            /Ask an admin to install it here: https?:\/\/[^/]+\/marketplace\//.test(
              String(message),
            ) &&
            String(message).endsWith(link),
          `${who} must get the marketplace link: ${response.text}`,
        );
      }
      const connection = await ctx.connectMcp(leadId);
      try {
        const tool = await callTool(connection, "extension-install", {
          registry: { name, version: "1.0.0", contentHash: v1.contentHash },
        });
        expect(
          tool.isError && tool.text.includes("Ask an admin") && tool.text.includes(link),
          `extension-install must refuse the Lead with the link: ${tool.text}`,
        );
      } finally {
        await connection.close();
      }
      expect(registry.requests.length === before, "a refused install reached the registry");

      // ── Only the content that the admin reviewed ─────────────────────────────
      const stale = await install({ ...v1, contentHash: v2.contentHash });
      expectStatus(stale, [409], "install with the hash of another content");
      answer = () => jsonResponse({ ...v1, files: { "hooks.ts": "export default () => {};\n" } });
      const swapped = await install(v1);
      answer = () => jsonResponse(v2);
      const other = await install({ ...v1, contentHash: v2.contentHash });
      answer = null;
      expectStatus(swapped, [409], "install of files that changed under the same hash");
      expectStatus(other, [503], "an answer that holds another version");
      for (const response of [stale, swapped]) {
        expect(
          asRecord(response.json).error === "registry_content_mismatch",
          `a changed content must say so: ${response.text}`,
        );
      }
      const reserved = await install(release("task-digest", "9.0.0"));
      expectStatus(reserved, [409], "a registry extension with a catalog name");
      expect(
        asRecord(reserved.json).error === "registry_name_reserved",
        `a catalog name must be refused: ${reserved.text}`,
      );
      expectStatus(await install(release(name, "3.0.0")), [404], "an unknown version");
      expect(rows().length === 0, "a refused install wrote a row");

      // ── An admin installs, then upgrades ─────────────────────────────────────
      // The first install comes from a dashboard on the operator key, with the admin picked in it.
      const installed = await install(v1, { headers: { "X-Swarm-User-Id": admin.userId } });
      expectStatus(installed, [200], "a picked admin installs from the registry");
      const extension = asRecord(asRecord(installed.json).extension);
      const id = asString(extension.id, "extension id");
      cleanup.add("uninstall the extension", async () => {
        await ctx.api("POST", `/api/extensions/${id}/disable`);
        await ctx.api("DELETE", `/api/extensions/${id}`);
      });
      expect(
        extension.source === "registry" &&
          extension.enabled === false &&
          extension.contentHash === v1.contentHash &&
          JSON.stringify(asRecord(installed.json).autoGranted) === '["send-task"]',
        `the install must store the source and grant the operations: ${installed.text.slice(0, 500)}`,
      );
      const current = (await list()).extensions[0];
      expect(
        asRecord(current?.installed).id === id && current?.updateAvailable === false,
        `the list must show the install: ${JSON.stringify(current)}`,
      );

      latest = v2;
      expect((await list()).extensions[0]?.updateAvailable === true, "an update must show");
      const outdated = (await search(leadId, { query: "probe" })).find(name);
      expect(
        outdated?.installed === true &&
          outdated.enabled === false &&
          outdated.updateAvailable === true,
        `extension-search must show the install and the update: ${JSON.stringify(outdated)}`,
      );
      expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable");
      const upgraded = await install(v2);
      expectStatus(upgraded, [200], "an admin installs the update");
      const active = asRecord(asRecord(upgraded.json).extension);
      expect(
        active.activeVersion === 2 && active.status === "enabled" && active.source === "registry",
        `the update must run: ${upgraded.text.slice(0, 500)}`,
      );
      expect((await list()).extensions[0]?.updateAvailable === false, "no update is left");

      // ── A built-in extension that is behind, and an inline one of the same name ──
      const shipped = "deploy-awareness";
      const { manifest, files } = release(shipped, "0.0.1");
      const older = { manifest, files };
      const installShipped = async (body: Record<string, unknown>, label: string) => {
        const response = await ctx.api("POST", "/api/extensions/install", { ...asAdmin, body });
        expectStatus(response, [200], label);
        return asRecord(asRecord(response.json).extension);
      };
      const removeShipped = async () => {
        const all = await ctx.api("GET", "/api/extensions");
        const row = asRecords(all.json, "extensions").find((e) => e.name === shipped);
        if (row) await ctx.api("DELETE", `/api/extensions/${row.id}`, asAdmin);
      };
      cleanup.add("uninstall the shipped extension", removeShipped);
      const expectUpdate = async (update: boolean, label: string) => {
        const item = asRecord((await ctx.api("GET", "/api/extensions/catalog")).json);
        const listed = asRecords(item, "extensions").find((e) => e.name === shipped);
        const found = (await search(leadId, { query: "deploy awareness" })).find(shipped);
        expect(
          listed?.installed !== null &&
            listed?.updateAvailable === update &&
            found?.installed === true &&
            found.updateAvailable === update,
          `${label}: expected updateAvailable ${update}: ${JSON.stringify([listed, found])}`,
        );
      };
      await setConfig("true", "EXTENSION_ALLOW_INLINE_INSTALL");
      await installShipped({ template: shipped }, "install from the catalog");
      await expectUpdate(false, "the catalog version");
      // The row keeps its source, so this is a catalog extension whose content is older.
      const behind = await installShipped(older, "store an older version");
      expect(behind.source === "catalog", `the row must stay a catalog one: ${behind.source}`);
      await expectUpdate(true, "a catalog extension that is behind");
      await removeShipped();
      const own = await installShipped(older, "install the same name inline");
      expect(own.source === "inline", `a new row must be inline: ${own.source}`);
      await expectUpdate(false, "an inline extension of the same name");
      await removeShipped();
      await setConfig("false", "EXTENSION_ALLOW_INLINE_INSTALL");

      // ── Broken, down and off ─────────────────────────────────────────────────
      const expectNoRegistry = async (status: string, label: string) => {
        const body = await list();
        expect(
          body.status === status && body.extensions.length === 0 && Boolean(body.message),
          `${label}: expected ${status}, got ${JSON.stringify(body)}`,
        );
        const refused = await ctx.api("GET", `/api/extensions/registry/${name}`);
        expectStatus(refused, [503], `${label}: detail`);
        expectStatus(await read("1.0.0"), [503], `${label}: files`);
        expectStatus(await install(v1), [503], `${label}: install`);
        const catalog = await ctx.api("GET", "/api/extensions/catalog");
        expectStatus(catalog, [200], `${label}: built-in catalog`);
        expect(asRecords(catalog.json, "extensions").length > 0, `${label}: empty catalog`);
        const found = await search(leadId, { query: "task digest" });
        expect(
          found.registry === status &&
            found.text.includes("Only built-in ones") &&
            found.find("task-digest") !== undefined,
          `${label}: extension-search must keep the built-in results: ${found.text}`,
        );
      };
      answer = () => jsonResponse({ extensions: [{ name }] });
      await expectNoRegistry("unavailable", "an answer that breaks the contract");
      registry.stop();
      await expectNoRegistry("unavailable", "a registry that is down");
      await setRegistry("");
      await expectNoRegistry("disabled", "an empty registry URL");
      await setMarketplace("false");
      await expectMarketplaceOff("flag set to false");
    });
  },
};
