import { asRecord, expect, expectStatus } from "../http";
import type { McpConnection } from "../mcp";
import type { Scenario, ScenarioContext } from "../run";
import { legacyExtensionsFixture } from "./extension-helpers";
import { ask, registerLead, registerWorker } from "./slack-helpers";

/**
 * Install accepts only names from the predefined catalog. The SUT serves the bundled
 * catalog (templates/extensions/), so this scenario installs real templates by name.
 */
async function install(
  ctx: ScenarioContext,
  template: string,
  config?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await ctx.api("POST", "/api/extensions/install", {
    body: { template, ...(config ? { config } : {}) },
  });
  expectStatus(response, [200], `install ${template}`);
  return asRecord(response.json);
}

async function enable(ctx: ScenarioContext, id: string): Promise<Record<string, unknown>> {
  const response = await ctx.api("POST", `/api/extensions/${id}/enable`);
  expectStatus(response, [200], `enable extension ${id}`);
  return asRecord(asRecord(response.json).extension);
}

async function disable(ctx: ScenarioContext, id: string): Promise<void> {
  expectStatus(
    await ctx.api("POST", `/api/extensions/${id}/disable`),
    [200],
    `disable extension ${id}`,
  );
}

async function cleanupExtensions(ctx: ScenarioContext, ids: Set<string>): Promise<void> {
  for (const id of [...ids].reverse()) {
    const current = await ctx.api("GET", `/api/extensions/${id}`);
    if (current.status === 404) continue;
    expectStatus(current, [200], `read extension ${id} during cleanup`);
    if (asRecord(asRecord(current.json).extension).enabled === true) await disable(ctx, id);
    const deleted = await ctx.api("DELETE", `/api/extensions/${id}`);
    expectStatus(deleted, [200], `uninstall extension ${id}`);
    const assets = asRecord(asRecord(deleted.json).assets);
    expect(
      Array.isArray(assets.deleted) && Array.isArray(assets.detached),
      `uninstall of extension ${id} did not report its assets`,
    );
  }
}

function catalogItems(value: unknown): Record<string, unknown>[] {
  const items = asRecord(value).extensions;
  expect(Array.isArray(items), "Extension catalog has no extensions array");
  return items.map(asRecord);
}

function extensionId(extension: Record<string, unknown>, label: string): string {
  const id = extension.id;
  expect(typeof id === "string", `${label} has no extension id`);
  return id;
}

/**
 * On a second API whose database holds a legacy installation (from before migration 463) of
 * `github-sender-allowlist`, disabled, so its `ext:` agent was never created. A worker renames
 * itself to that agent name. Installing the template over the legacy installation needs the
 * `ext:` agent, finds the worker instead, and answers 409. The worker keeps its role.
 */
async function legacyClaimRefused(ctx: ScenarioContext): Promise<void> {
  const name = "github-sender-allowlist";
  const sut = await ctx.startFixtureSut(
    await legacyExtensionsFixture(`extensions-legacy-claim-${ctx.nonce}`, [
      {
        id: `legacy-claim-${ctx.nonce}`,
        name,
        manifest: {
          name,
          description: "Legacy install",
          version: "0.9.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: {
          "hooks.ts":
            'import type { SwarmExtension } from "swarm-extension";\nconst extension: SwarmExtension = () => {};\nexport default extension;\n',
        },
        enabled: false,
      },
    ]),
  );
  try {
    const registered = await sut.api("POST", "/api/agents", {
      body: { name: `e2e-legacy-claim-${ctx.nonce}`, role: "worker", status: "online" },
    });
    expectStatus(registered, [201], "register the claiming worker");
    const workerId = String(asRecord(registered.json).id);
    expectStatus(
      await sut.api("PUT", `/api/agents/${workerId}/name`, {
        agentId: workerId,
        body: { name: `ext:${name}` },
      }),
      [200],
      "worker renames itself to the legacy extension identity name",
    );
    const legacyBefore = await sut.api("GET", `/api/extensions/legacy-claim-${ctx.nonce}`);
    expectStatus(legacyBefore, [200], "read pre-467 legacy extension");
    expect(
      asRecord(asRecord(legacyBefore.json).extension).source === "legacy",
      `pre-467 extension did not keep source legacy: ${JSON.stringify(legacyBefore.json)}`,
    );
    expectStatus(
      await sut.api("POST", "/api/extensions/install", { body: { template: name } }),
      [409],
      "refuse install over a worker-held ext name",
    );
    const worker = await sut.api("GET", `/api/agents/${workerId}`);
    expectStatus(worker, [200], "read the renamed worker");
    expect(
      asRecord(worker.json).role !== "extension" && asRecord(worker.json).maxTasks !== 0,
      "Install adopted a worker row as the extension identity",
    );
  } finally {
    await sut.stop();
  }
}

export const extensions: Scenario = {
  name: "extensions",
  order: 170,
  async run(ctx) {
    const installedIds = new Set<string>();
    const leftoverTaskIds: string[] = [];
    let leadConnection: McpConnection | undefined;
    let workerConnection: McpConnection | undefined;

    try {
      const leadId = await registerLead(ctx, `e2e-extension-lead-${ctx.nonce}`);
      leadConnection = await ctx.connectMcp(leadId);
      await leadConnection.listTools();

      const listed = asRecord(await leadConnection.callTool("extension-list", {}));
      expect(listed.isError !== true, "extension-list returned isError");

      const catalogTool = asRecord(await leadConnection.callTool("extension-catalog", {}));
      expect(catalogTool.isError !== true, "extension-catalog returned isError");
      const catalogNames = catalogItems(catalogTool.structuredContent).map((item) => item.name);
      for (const template of [
        "require-ticket-ref",
        "require-verification-note",
        "notify-on-complete",
      ]) {
        expect(catalogNames.includes(template), `extension-catalog does not list ${template}`);
      }

      // Inline bundles and names outside the catalog are refused before anything is stored.
      const inline = await ctx.api("POST", "/api/extensions/install", {
        body: {
          manifest: {
            name: "e2e-inline",
            description: "Inline bundle",
            version: "1.0.0",
            runtime: "api",
            assets: { hooks: "hooks.ts" },
          },
          files: { "hooks.ts": "export default () => {};" },
        },
      });
      expectStatus(inline, [400], "reject inline extension bundle");
      expect(
        asRecord(inline.json).error === "inline_install_disabled",
        "Inline install was not rejected as inline_install_disabled",
      );
      const unknown = await ctx.api("POST", "/api/extensions/install", {
        body: { template: `e2e-missing-${ctx.nonce}` },
      });
      expectStatus(unknown, [404], "reject unknown extension template");

      const drafted = asRecord(
        await leadConnection.callTool("extension-install", {
          template: "require-verification-note",
        }),
      );
      expect(drafted.isError !== true, "extension-install returned isError");
      expect(
        asRecord(drafted.structuredContent).source === "catalog",
        `extension-install did not return source catalog: ${JSON.stringify(drafted.structuredContent)}`,
      );
      const catalog = await ctx.api("GET", "/api/extensions/catalog");
      expectStatus(catalog, [200], "read extension catalog after MCP install");
      const catalogEntries = catalogItems(catalog.json);
      expect(
        catalogEntries.length === 10,
        `expected 10 catalog entries, got ${catalogEntries.length}`,
      );
      for (const item of catalogEntries) {
        const listing = asRecord(item.listing);
        expect(
          listing.name === item.name &&
            listing.source === "catalog" &&
            listing.publisher === "Desplega" &&
            listing.verified === true &&
            typeof listing.contentHash === "string" &&
            /^[0-9a-f]{64}$/.test(listing.contentHash) &&
            Array.isArray(listing.events) &&
            Array.isArray(listing.operations) &&
            Array.isArray(listing.assets),
          `Catalog entry ${String(item.name)} has invalid resolved listing`,
        );
      }
      const verificationEntry = catalogEntries.find(
        (item) => item.name === "require-verification-note",
      );
      expect(verificationEntry, "Catalog does not list require-verification-note");
      const verificationInstalled = asRecord(verificationEntry.installed);
      expect(
        verificationInstalled.version === 1 && verificationInstalled.enabled === false,
        "Catalog does not show the MCP install as a disabled version 1",
      );

      // Catalog detail route returns manifest, files, readme, and resolved listing;
      // unknown names return 404; both catalog routes require auth and allow workers.
      const unauthList = await ctx.api("GET", "/api/extensions/catalog", { apiKey: null });
      expectStatus(unauthList, [401], "unauthenticated catalog list");
      const unauthDetail = await ctx.api("GET", "/api/extensions/catalog/task-digest", {
        apiKey: null,
      });
      expectStatus(unauthDetail, [401], "unauthenticated catalog detail");
      const missingDetail = await ctx.api(
        "GET",
        `/api/extensions/catalog/e2e-missing-${ctx.nonce}`,
      );
      expectStatus(missingDetail, [404], "unknown catalog extension detail");
      const digestDetail = await ctx.api("GET", "/api/extensions/catalog/task-digest");
      expectStatus(digestDetail, [200], "read task-digest catalog detail");
      const digestBody = asRecord(digestDetail.json);
      const digestManifest = asRecord(digestBody.manifest);
      const digestFiles = asRecord(digestBody.files);
      const digestListing = asRecord(digestBody.listing);
      expect(
        digestBody.name === "task-digest" &&
          digestManifest.name === "task-digest" &&
          typeof digestBody.readme === "string" &&
          digestBody.readme.length > 0 &&
          typeof digestFiles["hooks.ts"] === "string" &&
          typeof digestFiles["scripts/collect.ts"] === "string" &&
          typeof digestFiles["workflows/report.yaml"] === "string" &&
          typeof digestFiles["skills/task-digest-guide/SKILL.md"] === "string" &&
          digestListing.source === "catalog" &&
          digestListing.publisher === "Desplega" &&
          digestListing.verified === true &&
          Array.isArray(digestListing.operations) &&
          digestListing.operations.includes("get-tasks") &&
          Array.isArray(digestListing.events) &&
          digestListing.events.includes("post.task.completed") &&
          digestListing.events.includes("post.task.failed"),
        `Catalog detail for task-digest is incomplete: ${JSON.stringify(Object.keys(digestBody))}`,
      );
      const digestAssets = (digestListing.assets as unknown[]).map(asRecord);
      const scheduleAsset = digestAssets.find((asset) => asset.name === "task-digest-daily");
      const scriptAsset = digestAssets.find((asset) => asset.name === "task-digest-collect");
      expect(
        scheduleAsset !== undefined &&
          scheduleAsset.kind === "schedule" &&
          scheduleAsset.path === undefined &&
          scriptAsset !== undefined &&
          scriptAsset.path === "scripts/collect.ts",
        `task-digest listing assets mismatch: ${JSON.stringify(digestAssets)}`,
      );
      const verificationId = extensionId(verificationInstalled, "require-verification-note");
      installedIds.add(verificationId);
      const mcpListAfterInstall = asRecord(await leadConnection.callTool("extension-list", {}));
      expect(mcpListAfterInstall.isError !== true, "extension-list after install returned isError");
      const mcpVerificationRow = catalogItems(mcpListAfterInstall.structuredContent).find(
        (item) => item.id === verificationId,
      );
      expect(
        mcpVerificationRow?.source === "catalog" &&
          mcpVerificationRow.description === verificationEntry.description &&
          String(mcpVerificationRow.link).endsWith(`/settings/extensions/${verificationId}`),
        `extension-list did not return the source, description and link: ${JSON.stringify(mcpVerificationRow)}`,
      );
      const extensionList = await ctx.api("GET", "/api/extensions");
      expectStatus(extensionList, [200], "list extensions after MCP install");
      const extensionRows = asRecord(extensionList.json).extensions;
      expect(Array.isArray(extensionRows), "Extension list has no extensions array");
      const verificationRow = extensionRows
        .map(asRecord)
        .find((extension) => extension.id === verificationId);
      expect(verificationRow, "MCP install did not store require-verification-note");
      expect(
        verificationRow.enabled === false && verificationRow.status === "disabled",
        "MCP install did not store a disabled draft",
      );

      // A new install creates no ext:<name> identity, so a worker that renamed itself to
      // that name keeps its own role, and the install goes through without it.
      const claimTemplate = "github-sender-allowlist";
      const claimWorkerId = await registerWorker(ctx, `e2e-extension-claim-${ctx.nonce}`);
      expectStatus(
        await ctx.api("GET", "/api/extensions/catalog", { agentId: claimWorkerId }),
        [200],
        "worker reads catalog list",
      );
      expectStatus(
        await ctx.api("GET", "/api/extensions/catalog/task-digest", { agentId: claimWorkerId }),
        [200],
        "worker reads catalog detail",
      );
      expectStatus(
        await ctx.api("PUT", `/api/agents/${claimWorkerId}/name`, {
          agentId: claimWorkerId,
          body: { name: `ext:${claimTemplate}` },
        }),
        [200],
        "worker renames itself to an extension identity name",
      );
      const claimed = await ctx.api("POST", "/api/extensions/install", {
        agentId: claimWorkerId,
        body: { template: claimTemplate },
      });
      if (claimed.status === 200) {
        installedIds.add(extensionId(asRecord(asRecord(claimed.json).extension), claimTemplate));
      }
      expectStatus(claimed, [200], "install next to a worker-held ext name");
      expect(
        asRecord(asRecord(claimed.json).extension).identityMode === "principal" &&
          asRecord(asRecord(claimed.json).extension).agentId === null,
        `the install took an agent identity: ${JSON.stringify(claimed.json)}`,
      );
      const claimWorker = await ctx.api("GET", `/api/agents/${claimWorkerId}`);
      expectStatus(claimWorker, [200], "read the renamed worker");
      expect(
        asRecord(claimWorker.json).role !== "extension" &&
          asRecord(claimWorker.json).maxTasks !== 0,
        "Install adopted a worker row as the extension identity",
      );
      expectStatus(
        await ctx.api("PUT", `/api/agents/${claimWorkerId}/name`, {
          agentId: claimWorkerId,
          body: { name: `e2e-extension-claim-${ctx.nonce}` },
        }),
        [200],
        "restore the renamed worker's name",
      );
      // A legacy installation still binds its ext:<name> identity, never by name alone: a
      // worker that holds that name keeps its own role, and the install is refused.
      await legacyClaimRefused(ctx);

      const ticketInstall = await install(ctx, "require-ticket-ref", { origins: ["rest"] });
      const ticket = asRecord(ticketInstall.extension);
      const ticketId = extensionId(ticket, "require-ticket-ref");
      installedIds.add(ticketId);
      expect(ticket.version === 1, "First require-ticket-ref install is not version 1");
      expect(
        ticket.source === "catalog",
        `Catalog install did not record source catalog: ${JSON.stringify(ticket)}`,
      );
      await enable(ctx, ticketId);
      const blockedTask = await ctx.api("POST", "/api/tasks", {
        body: { task: `blocked extension task ${ctx.nonce}` },
      });
      expectStatus(blockedTask, [422], "block REST task without a ticket reference");
      const ticketedTask = await ctx.api("POST", "/api/tasks", {
        body: { task: `ENG-123 ticketed extension task ${ctx.nonce}` },
      });
      expectStatus(ticketedTask, [201], "allow REST task with a ticket reference");
      // The lead registered above auto-claims this pool task. Cancel it on the way
      // out, or it stays pending on the lead and the next scenario's poll gets it.
      leftoverTaskIds.push(String(asRecord(ticketedTask.json).id));

      // A blocked Slack-origin task must surface the extension's reason in the thread.
      const patchedTicket = await ctx.api("PATCH", `/api/extensions/${ticketId}`, {
        body: { config: { origins: ["slack"] } },
      });
      expectStatus(patchedTicket, [200], "point require-ticket-ref at the slack origin");
      expect(
        asRecord(asRecord(patchedTicket.json).extension).source === "catalog",
        `PATCH changed source of catalog extension: ${JSON.stringify(patchedTicket.json)}`,
      );
      const blockedSlackMessage = await ask(ctx, `blocked slack task ${ctx.nonce}`);
      await ctx.slack.waitForMessage(
        (message) =>
          message.thread_ts === blockedSlackMessage.ts &&
          JSON.stringify(message).includes("Task must reference a ticket"),
        { timeoutMs: 30_000 },
      );
      await disable(ctx, ticketId);

      // Reinstalling an unchanged template dedupes instead of storing a new version.
      const reinstall = await install(ctx, "require-ticket-ref", { origins: ["slack"] });
      expect(reinstall.contentDeduped === true, "Unchanged template reinstall was not deduped");
      expect(
        asRecord(reinstall.extension).version === 1,
        "Unchanged template reinstall created a new version",
      );
      const activated = await ctx.api("POST", `/api/extensions/${ticketId}/activate-version`, {
        body: { version: 1 },
      });
      expectStatus(activated, [200], "activate require-ticket-ref version 1");
      expect(
        asRecord(asRecord(activated.json).extension).activeVersion === 1,
        "Activated require-ticket-ref version is not 1",
      );
      await disable(ctx, ticketId);

      const toolWorkerId = await registerWorker(ctx, `e2e-extension-tool-${ctx.nonce}`);
      const toolTask = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `extension tool task ${ctx.nonce}`,
          routingReason: "human_pinned",
          agentId: toolWorkerId,
          source: "api",
        },
      });
      expectStatus(toolTask, [201], "create extension tool task");
      const toolTaskId = asRecord(toolTask.json).id;
      expect(typeof toolTaskId === "string", "Extension tool task has no id");
      expectStatus(
        await ctx.api("GET", "/api/poll", { agentId: toolWorkerId }),
        [200],
        "claim extension tool task",
      );

      const notifyInstall = await install(ctx, "notify-on-complete", {
        channelId: "C0GENERAL0",
        includeFailed: false,
      });
      const notifyId = extensionId(asRecord(notifyInstall.extension), "notify-on-complete");
      installedIds.add(notifyId);
      // It runs as the extension itself. Its content is the catalog entry of this image, so the
      // install grants its Slack post and task content read (install is consent), with no admin step.
      expect(
        JSON.stringify(notifyInstall.autoGranted) ===
          JSON.stringify(["slack-post", "task-content-read"]),
        `the catalog install was not granted its expected operations: ${JSON.stringify(notifyInstall)}`,
      );
      await enable(ctx, notifyId);
      await enable(ctx, verificationId);

      // Native harness calls reach only extensions that opt in with toolSources "native".
      // require-verification-note keeps the default ["mcp"], so the same unverified
      // completion reported as a native call is not gated.
      const nativeCall = {
        harness: "pi",
        tool: "store-progress",
        nativeTool: "store-progress",
        args: { taskId: toolTaskId, status: "completed", output: "finished" },
      };
      const nativePre = await ctx.api("POST", "/api/tool-hooks", {
        agentId: toolWorkerId,
        body: { phase: "pre", ...nativeCall },
      });
      expectStatus(nativePre, [200], "native pre tool hook");
      expect(
        asRecord(nativePre.json).action === "continue",
        "An extension without toolSources native gated a native tool call",
      );
      const nativePost = await ctx.api("POST", "/api/tool-hooks", {
        agentId: toolWorkerId,
        body: { phase: "post", ...nativeCall, result: { ok: true }, durationMs: 5 },
      });
      expectStatus(nativePost, [202], "native post tool hook");
      expectStatus(
        await ctx.api("POST", "/api/tool-hooks", { body: { phase: "pre", ...nativeCall } }),
        [400],
        "native tool hook without X-Agent-ID",
      );

      workerConnection = await ctx.connectMcp(toolWorkerId);
      const unverified = asRecord(
        await workerConnection.callTool("store-progress", {
          taskId: toolTaskId,
          status: "completed",
          output: "finished",
        }),
      );
      expect(
        unverified.isError === true,
        "require-verification-note did not reject an unverified completion",
      );
      const verified = asRecord(
        await workerConnection.callTool("store-progress", {
          taskId: toolTaskId,
          status: "completed",
          output: `Verified: e2e extension completion ${ctx.nonce}`,
        }),
      );
      expect(verified.isError !== true, "require-verification-note rejected a verified completion");
      // notify-on-complete posts through the extension's own SDK (ctx.swarm.slack_post).
      await ctx.slack.waitForMessage(
        (message) =>
          message.channel === "C0GENERAL0" &&
          JSON.stringify(message).includes(toolTaskId.slice(0, 8)) &&
          JSON.stringify(message).includes("completed"),
        { timeoutMs: 30_000 },
      );
      await disable(ctx, verificationId);
      await disable(ctx, notifyId);
    } finally {
      await workerConnection?.close();
      await leadConnection?.close();
      await cleanupExtensions(ctx, installedIds);
      for (const taskId of leftoverTaskIds) {
        await ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: {} });
      }
    }
  },
};
