import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { Cleanup } from "./platformb-helpers";
import { agentFsGlobalConfigIds } from "./script-fs-private-agent-fs";
import {
  callToolOk,
  expectRunOk,
  registerAgent,
  type Stub,
  startStub,
  structured,
} from "./script-helpers";
import { configureAgentFs, removeConfigs } from "./sheets-helpers";

type OtlpSpan = { name: string; traceId: string; spanId: string; parentSpanId?: string };

const randomHex = (length: number) =>
  crypto.randomUUID().replaceAll("-", "").slice(0, length).replace(/^0/, "1");

/** The trace headers of a caller: a worker session, or a browser. */
function caller() {
  const traceId = randomHex(32);
  const spanId = randomHex(16);
  return {
    traceId,
    spanId,
    headers: {
      traceparent: `00-${traceId}-${spanId}-01`,
      tracestate: "e2e=1",
      baggage: "customer=private",
    },
  };
}

const SEED = "hello from the drive\n";

function expectNoTraceHeaders(requests: Stub["seen"], where: string) {
  const leaked = requests.filter(({ headers }) =>
    ["traceparent", "tracestate", "baggage"].some((name) => headers[name] !== undefined),
  );
  expect(
    leaked.length === 0,
    `${where} got trace headers: ${JSON.stringify(leaked).slice(0, 500)}`,
  );
}

/**
 * One trace across the swarm and agent-fs. Each path from the API to agent-fs (an MCP tool,
 * a file upload and download, agent provisioning, the /agentfs proxy, a script on both
 * executors) sends a `traceparent` that names the swarm span it runs under, in the caller's
 * trace. `baggage`, which a browser can fill, never leaves the API, and no other host gets a
 * trace header, also not after a redirect from agent-fs. With OTel off no path sends one,
 * whatever the caller sent.
 */
export const platformOtelAgentFs: Scenario = {
  name: "platform-otel-agent-fs",
  order: 638.8,
  async run(ctx) {
    const cleanup = new Cleanup();
    const org = `org-${ctx.nonce}`;
    const drive = `drive-${ctx.nonce}`;
    const ownKey = `af_own_otel_${ctx.nonce}`;
    const collector = startStub(() => Response.json({}));
    const other = startStub(() => new Response(SEED));
    const agentFs = startStub((request, body) => {
      const { pathname } = new URL(request.url);
      if (request.method === "PUT") {
        return Response.json({ version: 1, contentHash: crypto.randomUUID(), deduped: false });
      }
      if (pathname.endsWith("hop.md/raw")) return Response.redirect(`${other.origin}/hop`, 302);
      if (pathname.endsWith("/raw")) return new Response(SEED);
      if (body.includes('"op":"sql"')) {
        return Response.json({
          columns: [],
          rows: [],
          rowCount: 0,
          truncated: false,
          files: [],
          elapsedMs: 1,
        });
      }
      return Response.json({ userId: "svc", path: "/notes/t.csv", currentVersion: 1 });
    });
    cleanup.add("stop stubs", () => {
      for (const stub of [collector, other, agentFs]) stub.stop();
    });
    const before = new Set((await agentFsGlobalConfigIds(ctx)).keys());
    cleanup.add("drop agent-fs config and restart without it", async () => {
      for (const id of (await agentFsGlobalConfigIds(ctx)).keys()) {
        if (!before.has(id)) await removeConfigs(ctx, [id]);
      }
      await ctx.restartSut();
    });

    const spans = (): OtlpSpan[] =>
      collector.seen
        .filter((request) => request.path === "/v1/traces")
        .flatMap(
          ({ body }) =>
            (
              JSON.parse(body) as { resourceSpans?: { scopeSpans?: { spans?: OtlpSpan[] }[] }[] }
            ).resourceSpans?.flatMap((r) => r.scopeSpans?.flatMap((s) => s.spans ?? []) ?? []) ??
            [],
        );
    const since = async (stub: Stub, run: () => Promise<unknown>) => {
      const before = stub.seen.length;
      await run();
      return stub.seen.slice(before);
    };

    await cleanup.around(async () => {
      const deployment = {
        AGENT_FS_API_URL: agentFs.origin,
        API_AGENT_FS_API_KEY: `af_svc_otel_${ctx.nonce}`,
        AGENT_FS_DEFAULT_ORG_ID: org,
        AGENT_FS_DEFAULT_DRIVE_ID: drive,
        // The direct fetch of the loopback stubs below, on quickjs.
        SCRIPT_EGRESS_ALLOW_PRIVATE: "true",
      };
      await ctx.restartSut({
        env: {
          ...deployment,
          OTEL_EXPORTER_OTLP_ENDPOINT: collector.origin,
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
          OTEL_BSP_SCHEDULE_DELAY: "200",
        },
      });
      const agentId = await registerAgent(ctx, "otel-agent-fs");
      const configIds = await configureAgentFs(ctx, agentId, {
        ownKey,
        origin: agentFs.origin,
        org,
        drive,
      });
      cleanup.add("remove agent config", () => removeConfigs(ctx, configIds));
      const task = await ctx.api("POST", "/api/tasks", {
        body: { task: `agent-fs trace ${ctx.nonce}`, source: "api" },
      });
      expectStatus(task, [201], "create a task for attachments");
      const taskId = asString(asRecord(task.json).id, "task id");
      cleanup.add("cancel task", () =>
        ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: {} }),
      );
      const files = `/api/fs/tasks/${taskId}/files`;
      const upload = async (name: string, headers: Record<string, string>) => {
        const response = await ctx.api("POST", `${files}?name=${crypto.randomUUID()}-${name}`, {
          headers,
          rawBody: new Blob([SEED], { type: "text/plain" }),
        });
        expectStatus(response, [201], `upload ${name}`);
        return asString(asRecord(response.json).id, "attachment id");
      };
      const download = async (id: string, headers: Record<string, string>) => {
        const response = await ctx.api("GET", `${files}/${id}/raw`, { headers });
        expectStatus(response, [200], "download");
        expect(response.text === SEED, `downloaded ${response.text}`);
      };
      const tool = async (
        headers: Record<string, string>,
        name: string,
        args: Record<string, unknown>,
      ) => {
        const mcp = await ctx.connectMcp(agentId, { headers });
        try {
          return await callToolOk(mcp, name, args);
        } finally {
          await mcp.close();
        }
      };
      const plainId = await upload("plain.md", {});
      const hopId = await upload("hop.md", {});

      const paths: {
        label: string;
        /** The swarm span that agent-fs must continue. */
        parent: string;
        run: (headers: Record<string, string>) => Promise<unknown>;
      }[] = [
        {
          label: "MCP tool",
          parent: "mcp.tool data-query",
          run: (headers) =>
            tool(headers, "data-query", {
              sql: "SELECT 1 FROM t",
              tables: { t: "/notes/t.csv" },
              origin: "e2e",
            }),
        },
        {
          label: "file upload",
          parent: "POST /api/fs/tasks/{taskId}/files",
          run: (headers) => upload("notes.md", headers),
        },
        {
          label: "file download",
          parent: "GET /api/fs/tasks/{taskId}/files/{attachmentId}/raw",
          run: (headers) => download(plainId, headers),
        },
        {
          label: "agent provisioning",
          parent: "POST /api/fs/agent-credentials",
          run: async (headers) =>
            expectStatus(
              await ctx.api("POST", "/api/fs/agent-credentials", { agentId, headers }),
              [200],
              "agent credentials",
            ),
        },
        {
          label: "/agentfs proxy",
          parent: "GET /agentfs/{path}",
          run: async (headers) =>
            expectStatus(
              await ctx.api("GET", "/agentfs/auth/me", { headers, apiKey: ownKey }),
              [200],
              "proxied request",
            ),
        },
        ...["native", "quickjs"].map((executor) => ({
          label: `${executor} script`,
          parent: "POST /api/scripts/run",
          run: async (headers: Record<string, string>) => {
            const result = await tool(headers, "script-run", {
              executor,
              intent: `e2e agent-fs trace ${ctx.nonce}`,
              source: `export default async (_args, ctx) => ({
  drive: await ctx.fs.readFile("/afs/notes/seed.md"),
  hop: await ctx.fs.readFile("/afs/notes/hop.md"),
  broker: (await fetch("${agentFs.origin}/auth/me", {
    headers: { authorization: "Bearer [REDACTED:AGENT_FS_API_KEY]" },
  })).status,
  other: (await fetch("${other.origin}/direct")).status,
});`,
            });
            expectRunOk(asRecord(structured(result).data), `${executor} script`);
          },
        })),
      ];

      for (const { label, parent, run } of paths) {
        const from = caller();
        const sent = await since(agentFs, () => run(from.headers));
        expect(sent.length > 0, `${label}: agent-fs got no request`);
        for (const { method, path, headers } of sent) {
          const [, traceId, spanId] = (headers.traceparent ?? "").split("-");
          const where = `${label}, ${method} ${path}`;
          expect(traceId === from.traceId, `${where}: not in the trace: ${headers.traceparent}`);
          expect(headers.tracestate === "e2e=1", `${where}: tracestate ${headers.tracestate}`);
          expect(headers.baggage === undefined, `${where}: baggage reached agent-fs`);
          const named = () => spans().find((span) => span.spanId === spanId);
          expect(
            await pollUntil(() => named() !== undefined, 15_000, 100),
            `${where}: parent ${spanId} is not a swarm span`,
          );
          expect(named()?.name === parent, `${where}: parent is ${named()?.name}, not ${parent}`);
        }
      }
      const from = caller();
      const [first] = await since(agentFs, () => download(hopId, from.headers));
      expect(
        first?.headers.traceparent?.includes(from.traceId) === true,
        `redirected download: not in the trace: ${first?.headers.traceparent}`,
      );
      const otherPaths = other.seen.map((request) => request.path).sort();
      expect(
        otherPaths.join() === "/direct,/direct,/hop,/hop,/hop",
        `scripts and the download reached the other host: ${otherPaths.join()}`,
      );
      expectNoTraceHeaders(other.seen, "another host");

      await ctx.restartSut({ env: deployment });
      for (const { label, run } of paths) {
        const sent = await since(agentFs, () => run(caller().headers));
        expect(sent.length > 0, `OTel off, ${label}: agent-fs got no request`);
        expectNoTraceHeaders(sent, `agent-fs with OTel off, ${label}`);
      }
    });
  },
};
