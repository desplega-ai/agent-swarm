import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { adminToken, installInline } from "./extension-helpers";
import { deleteConfig, putConfig, reloadConfig } from "./platform-helpers";
import { Cleanup } from "./platformb-helpers";

/**
 * The `extension.*` telemetry: one event per real change of an extension, from the lifecycle
 * routes and from the dashboard relay. The name and the version of an extension leave the install
 * only when Agent Swarm publishes it: a catalog name, or a name from the public registry.
 */

const TEMPLATE = "task-digest";
const HOOKS = `import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("post.task.completed", async () => {});
};

export default extension;
`;

export const extensionTelemetry: Scenario = {
  name: "extension-telemetry",
  order: 643.6,
  async run(ctx) {
    const cleanup = new Cleanup();
    const secret = `acme-secret-${ctx.nonce}`;
    const bodies = () =>
      ctx.llm.requestsTo("/telemetry/v1/events").map((request) => asRecord(request.body));
    const first = bodies().length;
    const events = () =>
      bodies()
        .slice(first)
        .filter((body) => String(body.event).startsWith("extension."))
        .map((body) => {
          const properties = Object.entries(asRecord(body.properties)).filter(
            ([key]) => key.startsWith("extension_") || key === "is_update",
          );
          return { event: body.event, ...Object.fromEntries(properties.sort()) };
        });
    /** The events since the last call are exactly `expected`, in order. */
    let seen = 0;
    const expectEvents = async (label: string, expected: Record<string, unknown>[]) => {
      await pollUntil(() => events().length >= seen + expected.length, 10_000, 50);
      const got = events().slice(seen);
      const sorted = expected.map(({ event, ...rest }) => ({
        event,
        ...Object.fromEntries(Object.entries(rest).sort()),
      }));
      expect(JSON.stringify(got) === JSON.stringify(sorted), `${label}: ${JSON.stringify(got)}`);
      seen += got.length;
    };
    const change = async (method: string, path: string) =>
      expectStatus(
        await ctx.api(method, `/api/extensions/${path}`, method === "POST" ? { body: {} } : {}),
        [200],
        `${method} ${path}`,
      );
    const relay = async (event: string, properties: Record<string, unknown>) =>
      expectStatus(
        await ctx.api("POST", "/api/telemetry/ui-event", { body: { event, properties } }),
        [204],
        `relay ${event}`,
      );

    await cleanup.around(async () => {
      const admin = await adminToken(ctx.api, `extension-telemetry-${ctx.nonce}`);
      cleanup.add("demote the admin", () =>
        ctx.api("PUT", `/api/users/${admin.userId}/roles`, { body: { roles: ["viewer"] } }),
      );
      const inline = await putConfig(ctx, { key: "EXTENSION_ALLOW_INLINE_INSTALL", value: "true" });
      cleanup.add("turn inline installs off", async () => {
        await deleteConfig(ctx, asString(inline.id, "config id"));
        await reloadConfig(ctx);
      });
      cleanup.add("turn telemetry off", async () => {
        await putConfig(ctx, { key: "ANONYMIZED_TELEMETRY", value: "false" });
        await reloadConfig(ctx);
      });
      expectStatus(
        await ctx.api("POST", "/api/telemetry/enable", { body: { via: "settings" } }),
        [200],
        "turn telemetry on",
      );

      const install = async () => {
        const response = await ctx.api("POST", "/api/extensions/install", {
          body: { template: TEMPLATE },
        });
        expectStatus(response, [200], `install ${TEMPLATE}`);
        return asRecord(response.json);
      };
      const installed = await install();
      const id = asString(asRecord(installed.extension).id, "extension id");
      const published = {
        extension_name: TEMPLATE,
        extension_version: asRecord(installed.manifest).version,
        extension_source: "catalog",
      };
      // The repeated calls change nothing, so they send nothing.
      await install();
      await change("POST", `${id}/enable`);
      await change("POST", `${id}/enable`);
      await relay("extension.app_opened", { extension_name: TEMPLATE });
      await change("POST", `${id}/disable`);
      await change("POST", `${id}/disable`);
      await change("DELETE", id);
      await expectEvents("a published extension", [
        { event: "extension.installed", ...published, is_update: false },
        { event: "extension.enabled", ...published },
        { event: "extension.app_opened", extension_name: TEMPLATE },
        { event: "extension.disabled", ...published },
        { event: "extension.uninstalled", ...published },
      ]);

      const own = await installInline(ctx.api, {
        manifest: {
          name: secret,
          description: "An extension of the user",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": HOOKS },
      });
      const ownId = asString(asRecord(own.extension).id, "own extension id");
      await relay("extension.viewed", { extension_name: secret, extension_source: "inline" });
      // The server knows the source better than the caller.
      await relay("extension.viewed", { extension_name: secret, extension_source: "registry" });
      await relay("extension.app_opened", { extension_name: secret });
      await change("DELETE", ownId);
      await expectEvents("an extension of the user", [
        { event: "extension.installed", extension_source: "inline", is_update: false },
        { event: "extension.viewed", extension_source: "inline" },
        { event: "extension.viewed", extension_source: "registry" },
        { event: "extension.app_opened" },
        { event: "extension.uninstalled", extension_source: "inline" },
      ]);

      // Another registry holds names that are not ours.
      const setRegistry = async (value: string) => {
        const stored = await ctx.api("PUT", "/api/config", {
          apiKey: admin.token,
          body: { scope: "global", key: "EXTENSION_REGISTRY_URL", value },
        });
        expectStatus(stored, [200, 201], "an admin sets the registry");
        await reloadConfig(ctx);
        return asString(asRecord(stored.json).id, "config id");
      };
      const viewed = { extension_name: `probe-${ctx.nonce}`, extension_source: "registry" };
      const registryId = await setRegistry("https://registry.agent-swarm.dev/");
      cleanup.add("reset the registry", async () => {
        await ctx.api("DELETE", `/api/config/${registryId}`, { apiKey: admin.token });
        await reloadConfig(ctx);
      });
      await relay("extension.viewed", viewed);
      await setRegistry("https://registry.acme.example");
      await relay("extension.viewed", viewed);
      await expectEvents("registry names", [
        { event: "extension.viewed", ...viewed },
        { event: "extension.viewed", extension_source: "registry" },
      ]);

      expect(
        !JSON.stringify(bodies().slice(first)).includes(secret),
        "no telemetry holds the name of the user's extension",
      );
    });
  },
};
