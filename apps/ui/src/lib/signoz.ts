import type { McpServer } from "../api/types";
import type { IntegrationStatus } from "./integrations-status";

// Keep the OAuth hosts in sync with https://api.signoz.cloud/v2/regions.
export const SIGNOZ_REGIONS = ["us", "us2", "eu", "eu2", "in", "in2"] as const;

export function sigNozServer(region: (typeof SIGNOZ_REGIONS)[number]) {
  return {
    name: "signoz",
    transport: "http",
    scope: "swarm",
    url: `https://mcp.${region}.signoz.cloud/mcp`,
  } as const;
}

// Names are unique per scope and owner. Ignore agents' private servers.
export function findSigNozServer(servers: McpServer[]) {
  return servers.find((s) => s.name === "signoz" && s.scope === "swarm" && !s.ownerAgentId);
}

// Do not start OAuth or install a manually configured endpoint based on its name.
export function sigNozRegion(server: McpServer) {
  if (server.transport !== "http" || server.headers || server.headerConfigKeys) return;
  return SIGNOZ_REGIONS.find((region) => server.url === sigNozServer(region).url);
}

export function sigNozStatus(server: McpServer | undefined, connected: boolean): IntegrationStatus {
  if (!server || !sigNozRegion(server)) return "none";
  if (!server.isEnabled) return "disabled";
  return connected ? "configured" : "partial";
}
