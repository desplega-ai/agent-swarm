import { expect, pollUntil } from "../http";
import type { Scenario } from "../run";
import { type Stub, startStub } from "./script-helpers";

const TOKEN_SHAPES = (token: string) => [
  `/invite/${token}`,
  `/invites/${token}`,
  `/invites/${token}/accept`,
  `//invite/${token}`,
  `//invites/${token}`,
  `/agentfs/invites/${token}`,
  `/agentfs/invites/${token}/accept`,
  `/agentfs//invites/${token}`,
  `/agentfs/invites//${token}`,
  `//agentfs/invites/${token}`,
  `/agentfs/share/${token}/raw`,
  `//share//${token}`,
  `/site//${token}/`,
];

type Span = { attributes?: { key: string; value: { stringValue?: string } }[] };

const urlPaths = (collector: Stub) =>
  collector.seen
    .filter((request) => request.path === "/v1/traces")
    .flatMap(({ body }) =>
      (
        JSON.parse(body) as { resourceSpans?: { scopeSpans?: { spans?: Span[] }[] }[] }
      ).resourceSpans?.flatMap((r) => r.scopeSpans?.flatMap((s) => s.spans ?? []) ?? []),
    )
    .flatMap((span) => span?.attributes?.filter((a) => a.key === "url.path") ?? [])
    .map((attribute) => attribute.value.stringValue ?? "");

/**
 * Invite codes, agent-fs invite tokens and share tokens in a request path reach no sink: not the
 * API's own output, and not the exported spans or log records. Every path shape goes through a
 * real request with OTLP trace and log export on. An invites route with no token stays readable.
 */
export const platformOtelPathRedaction: Scenario = {
  name: "platform-otel-path-redaction",
  order: 638.9,
  async run(ctx) {
    const token = `fake-token-${ctx.nonce}`;
    const listRoute = `/agentfs/orgs/${ctx.nonce}/invites`;
    const collector = startStub(() => Response.json({}));
    const agentFs = startStub(() => Response.json({}));
    try {
      await ctx.restartSut({
        env: {
          AGENT_FS_API_URL: agentFs.origin,
          OTEL_EXPORTER_OTLP_ENDPOINT: collector.origin,
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
          OTEL_EXPORT_API_LOGS: "true",
          OTEL_BSP_SCHEDULE_DELAY: "200",
          OTEL_BLRP_SCHEDULE_DELAY: "200",
        },
      });
      const shapes = TOKEN_SHAPES(token);
      for (const path of [...shapes, listRoute]) {
        await (await fetch(`${ctx.baseUrl}${path}`)).arrayBuffer();
      }

      const exported = (path: string) =>
        collector.seen.filter((r) => r.path === path).map((r) => r.body);
      // The list route is last, so once its span and log record are out, the others are too.
      expect(
        await pollUntil(
          () =>
            urlPaths(collector).includes(listRoute) &&
            exported("/v1/logs").some((body) => body.includes(listRoute)),
          15_000,
          100,
        ),
        `span and log record of ${listRoute} never reached the collector`,
      );
      const redacted = urlPaths(collector).filter((path) => path.includes("[REDACTED]"));
      expect(
        redacted.length === shapes.length,
        `${redacted.length} of ${shapes.length} url.path values are redacted: ${redacted.join(" ")}`,
      );
      for (const [sink, text] of [
        ["API output", await ctx.sutLog()],
        ["exported spans", exported("/v1/traces").join("\n")],
        ["exported log records", exported("/v1/logs").join("\n")],
      ] as const) {
        const at = text.indexOf(token);
        expect(at === -1, `${sink} holds the token: ${text.slice(Math.max(0, at - 80), at + 40)}`);
      }
    } finally {
      await ctx.restartSut();
      collector.stop();
      agentFs.stop();
    }
  },
};
