import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { Cleanup } from "./platformb-helpers";
import { expectRunOk, registerAgent, runScript } from "./script-helpers";

const SEED = "hello from the drive\n";
const PRIVATE_REFUSAL = /^err:Script egress refused: .* is a private or loopback address/;

async function setAgentConfig(
  ctx: ScenarioContext,
  agentId: string,
  key: string,
  value: string,
): Promise<string> {
  const response = await ctx.api("PUT", "/api/config", {
    body: { scope: "agent", scopeId: agentId, key, value, isSecret: key === "AGENT_FS_API_KEY" },
  });
  expectStatus(response, [200], `set agent config ${key}`);
  return asString(asRecord(response.json).id, `config ${key} id`);
}

/** Global agent-fs config rows. The boot seeder writes some when a scenario deploys a stub agent-fs. */
export async function agentFsGlobalConfigIds(ctx: ScenarioContext): Promise<Map<string, string>> {
  const response = await ctx.api("GET", "/api/config?scope=global");
  expectStatus(response, [200], "list global config");
  return new Map(
    asRecords(response.json, "configs")
      .filter((config) => /^(API_)?AGENT_FS_/.test(asString(config.key, "config key")))
      .map((config) => [asString(config.id, "config id"), asString(config.key, "config key")]),
  );
}

/**
 * A loopback agent-fs stub: the boot seeder's provisioning routes, plus one drive file.
 * A PUT to a file keeps its bytes in memory and a later GET returns them.
 * `/hop/same/<path>` redirects within this origin; `/hop/name/<path>` sends the same
 * server under another host name, which is another origin.
 */
function startAgentFs(ctx: ScenarioContext, key: string, org: string, drive: string) {
  const hosts: string[] = [];
  const paths: string[] = [];
  const files = new Map<string, Uint8Array>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      hosts.push(request.headers.get("host") ?? "");
      paths.push(url.pathname);
      const post = request.method === "POST";
      if (url.pathname === "/auth/register")
        return Response.json({ apiKey: `af_svc_${ctx.nonce}` });
      if (url.pathname === "/auth/me") return Response.json({ id: "svc" });
      if (url.pathname === "/orgs") return Response.json(post ? { id: org } : { orgs: [] });
      if (url.pathname === `/orgs/${org}/drives`)
        return Response.json(post ? { id: drive } : { drives: [] });
      if (request.headers.get("authorization") !== `Bearer ${key}`) {
        return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
      }
      const raw = url.pathname.match(new RegExp(`^/orgs/${org}/drives/${drive}/files/(.+)/raw$`));
      const path = `/${decodeURIComponent(raw?.[1] ?? "")}`;
      const hop = path.match(/^\/hop\/(same|name)(\/.+)$/);
      if (raw && hop?.[2]) {
        const host = hop[1] === "same" ? url.host : `localhost:${url.port}`;
        const location = `http://${host}/orgs/${org}/drives/${drive}/files${hop[2]}/raw`;
        return new Response(null, { status: 302, headers: { location } });
      }
      if (raw && request.method === "PUT") {
        return request.arrayBuffer().then((body) => {
          files.set(path, new Uint8Array(body));
          return Response.json({ path });
        });
      }
      const stored = raw ? files.get(path) : undefined;
      if (stored) return new Response(stored);
      if (raw && path === "/notes/seed.md") return new Response(SEED);
      // Holds the drive request open, so a script fetch can run while it is in flight.
      if (raw && path === "/notes/slow.md") return Bun.sleep(500).then(() => new Response(SEED));
      return Response.json({ error: "NOT_FOUND", message: `not found: ${path}` }, { status: 404 });
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    hosts,
    /** Requests for drive files, not the seeder's provisioning routes. */
    fileRequests: () => paths.filter((path) => path.includes("/files/")),
    /** The bytes a PUT stored at a drive path, as UTF-8 text. */
    written: (path: string) => {
      const bytes = files.get(path);
      return bytes ? new TextDecoder().decode(bytes) : undefined;
    },
    stop: () => server.stop(true),
  };
}

/**
 * On quickjs, ctx.fs reaches an agent-fs that the deployment env (AGENT_FS_API_URL at
 * boot) puts on a private address, under the default deny egress policy. Only the drive
 * adapter gets this: a script's own fetch of that origin, a redirect to another origin,
 * and an agent-fs URL from stored config all stay refused.
 */
export const scriptFsPrivateAgentFs: Scenario = {
  name: "script-fs-private-agent-fs",
  order: 453,
  async run(ctx) {
    const cleanup = new Cleanup();
    const key = `af_own_${ctx.nonce}`;
    const org = `org-${ctx.nonce}`;
    const drive = `drive-${ctx.nonce}`;
    const written = `written by the script ${ctx.nonce}\n`;
    const before = new Set((await agentFsGlobalConfigIds(ctx)).keys());
    const deployed = startAgentFs(ctx, key, org, drive);
    const configured = startAgentFs(ctx, key, org, drive);
    cleanup.add("stop agent-fs stubs", () => {
      deployed.stop();
      configured.stop();
    });
    cleanup.add("drop agent-fs config and restart without it", async () => {
      for (const [id, name] of await agentFsGlobalConfigIds(ctx)) {
        if (before.has(id)) continue;
        expectStatus(await ctx.api("DELETE", `/api/config/${id}`), [200], `remove ${name}`);
      }
      await ctx.restartSut();
    });

    await cleanup.around(async () => {
      await ctx.restartSut({ env: { AGENT_FS_API_URL: deployed.origin } });
      const agentId = await registerAgent(ctx, "private-agent-fs");
      const steered = await registerAgent(ctx, "configured-agent-fs");
      for (const id of [agentId, steered]) {
        for (const [name, value] of [
          ["AGENT_FS_API_KEY", key],
          ["AGENT_FS_DEFAULT_ORG_ID", org],
          ["AGENT_FS_DEFAULT_DRIVE_ID", drive],
        ] as const) {
          const configId = await setAgentConfig(ctx, id, name, value);
          cleanup.add(`remove agent ${name}`, async () => {
            await ctx.api("DELETE", `/api/config/${configId}`);
          });
        }
      }
      // Stored config, not the deployment, aims this agent at another private origin.
      const urlId = await setAgentConfig(ctx, steered, "AGENT_FS_API_URL", configured.origin);
      cleanup.add("remove agent AGENT_FS_API_URL", async () => {
        await ctx.api("DELETE", `/api/config/${urlId}`);
      });

      const run = await runScript(
        ctx,
        agentId,
        {
          executor: "quickjs",
          intent: `e2e private agent-fs ${ctx.nonce}`,
          source: `export default async (_args, ctx) => {
  const attempt = async (run) => { try { return await run(); } catch (e) { return "err:" + e.message; } };
  // The script's own fetch of the agent-fs origin, around drive calls in every async shape.
  const probe = () => attempt(async () => String((await fetch("${deployed.origin}/auth/me")).status));
  return {
    drive: await attempt(() => ctx.fs.readFile("/afs/notes/seed.md")),
    write: await attempt(async () => {
      await ctx.fs.writeFile("/afs/notes/written.md", ${JSON.stringify(written)});
      return ctx.fs.readFile("/afs/notes/written.md");
    }),
    same: await attempt(() => ctx.fs.readFile("/afs/hop/same/notes/seed.md")),
    name: await attempt(() => ctx.fs.readFile("/afs/hop/name/notes/seed.md")),
    direct: await probe(),
    inFlight: await (async () => {
      const slow = ctx.fs.readFile("/afs/notes/slow.md");
      const outcome = await probe();
      await slow;
      return outcome;
    })(),
    inThen: await ctx.fs.readFile("/afs/notes/seed.md").then(() => probe()),
    afterAwait: await (async () => {
      await ctx.fs.readFile("/afs/notes/seed.md");
      return probe();
    })(),
    timerInFlight: await new Promise((done) => {
      const slow = ctx.fs.readFile("/afs/notes/slow.md");
      setTimeout(() => probe().then((outcome) => slow.then(() => done(outcome))), 10);
    }),
    timerInThen: await new Promise((done) => {
      ctx.fs.readFile("/afs/notes/seed.md").then(() => setTimeout(() => probe().then(done), 0));
    }),
  };
};`,
        },
        "quickjs ctx.fs to the deployment's private agent-fs",
      );
      expectRunOk(run, "quickjs ctx.fs to the deployment's private agent-fs");
      const result = asRecord(run.result);
      expect(result.drive === SEED, `ctx.fs reads the drive: ${JSON.stringify(result)}`);
      expect(result.write === written, `ctx.fs writes the drive: ${String(result.write)}`);
      expect(
        deployed.written("/notes/written.md") === written,
        `the drive holds the written bytes: ${JSON.stringify(deployed.written("/notes/written.md"))}`,
      );
      expect(result.same === SEED, `a same-origin redirect is followed: ${result.same}`);
      expect(
        PRIVATE_REFUSAL.test(String(result.name)),
        `a redirect to another origin is refused: ${result.name}`,
      );
      const probes = ["direct", "inFlight", "inThen", "afterAwait", "timerInFlight", "timerInThen"];
      const leaked = probes.filter((probe) => !PRIVATE_REFUSAL.test(String(result[probe])));
      expect(
        leaked.length === 0,
        `a script's own fetch follows the policy, also around a drive call; not refused: ${leaked
          .map((probe) => `${probe}=${String(result[probe])}`)
          .join(", ")}`,
      );
      const port = new URL(deployed.origin).port;
      expect(
        deployed.hosts.every((host) => host === `127.0.0.1:${port}`),
        `no request left the exact origin: ${JSON.stringify(deployed.hosts)}`,
      );

      const steeredRun = await runScript(
        ctx,
        steered,
        {
          executor: "quickjs",
          intent: `e2e configured agent-fs ${ctx.nonce}`,
          source: `export default async (_args, ctx) => {
  try { return await ctx.fs.readFile("/afs/notes/seed.md"); } catch (e) { return "err:" + e.message; }
};`,
        },
        "quickjs ctx.fs to a configured private agent-fs",
      );
      expectRunOk(steeredRun, "quickjs ctx.fs to a configured private agent-fs");
      expect(
        PRIVATE_REFUSAL.test(String(steeredRun.result)),
        `stored config cannot choose the trusted origin: ${String(steeredRun.result)}`,
      );
      expect(configured.hosts.length === 0, "the configured agent-fs got no request");
    });
  },
};

async function setGlobalConfig(ctx: ScenarioContext, key: string, value: string): Promise<void> {
  const response = await ctx.api("PUT", "/api/config", { body: { scope: "global", key, value } });
  expectStatus(response, [200], `set global config ${key}`);
}

const READ_SEED = `export default async (_args, ctx) => {
  try { return await ctx.fs.readFile("/afs/notes/seed.md"); } catch (e) { return "err:" + e.message; }
};`;

/**
 * A stored GLOBAL AGENT_FS_API_URL never becomes the trusted origin, also after a restart.
 * The trailing slash matters: the boot seeder strips it and writes the result back to
 * process.env, so the live value no longer equals the injected stored value. The trusted
 * value must come from the environment the process started with, not from process.env.
 */
export const scriptFsStoredAgentFsUrl: Scenario = {
  name: "script-fs-stored-agent-fs-url",
  order: 454,
  async run(ctx) {
    const cleanup = new Cleanup();
    const key = `af_own_${ctx.nonce}`;
    const org = `org-${ctx.nonce}`;
    const drive = `drive-${ctx.nonce}`;
    const before = new Set((await agentFsGlobalConfigIds(ctx)).keys());
    const deployed = startAgentFs(ctx, key, org, drive);
    const stored = startAgentFs(ctx, key, org, drive);
    cleanup.add("stop agent-fs stubs", () => {
      deployed.stop();
      stored.stop();
    });
    cleanup.add("drop agent-fs config and restart without it", async () => {
      for (const [id, name] of await agentFsGlobalConfigIds(ctx)) {
        if (before.has(id)) continue;
        expectStatus(await ctx.api("DELETE", `/api/config/${id}`), [200], `remove ${name}`);
      }
      await ctx.restartSut();
    });

    await cleanup.around(async () => {
      const agentId = await registerAgent(ctx, "stored-agent-fs");
      for (const [name, value] of [
        ["AGENT_FS_API_KEY", key],
        ["AGENT_FS_DEFAULT_ORG_ID", org],
        ["AGENT_FS_DEFAULT_DRIVE_ID", drive],
      ] as const) {
        const configId = await setAgentConfig(ctx, agentId, name, value);
        cleanup.add(`remove agent ${name}`, async () => {
          await ctx.api("DELETE", `/api/config/${configId}`);
        });
      }
      await setGlobalConfig(ctx, "AGENT_FS_API_URL", `${stored.origin}/`);

      for (const deployment of [undefined, deployed.origin]) {
        const label = deployment ? "with a deployment URL" : "without a deployment URL";
        await ctx.restartSut(deployment ? { env: { AGENT_FS_API_URL: deployment } } : undefined);
        const run = await runScript(
          ctx,
          agentId,
          { executor: "quickjs", intent: `e2e stored agent-fs ${ctx.nonce}`, source: READ_SEED },
          `quickjs ctx.fs to a stored global agent-fs URL, ${label}`,
        );
        expectRunOk(run, `stored global agent-fs URL, ${label}`);
        expect(
          PRIVATE_REFUSAL.test(String(run.result)),
          `stored global config cannot choose the trusted origin, ${label}: ${String(run.result)}`,
        );
        expect(
          stored.fileRequests().length === 0,
          `the stored agent-fs got no drive request, ${label}: ${JSON.stringify(stored.fileRequests())}`,
        );
      }
      expect(deployed.fileRequests().length === 0, "the deployment agent-fs got no drive request");
    });
  },
};
