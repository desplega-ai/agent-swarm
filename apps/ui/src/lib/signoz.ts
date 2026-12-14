import type { McpServer } from "../api/types";
import type { IntegrationStatus } from "./integrations-status";

// Accept only one DNS label. Never use a host or URL supplied by region discovery.
export function isSigNozRegion(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
}

export function sigNozServer(region: string) {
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
  // A saved connection must still work if region discovery is offline.
  const region = server.url?.split(".")[1];
  if (isSigNozRegion(region) && server.url === sigNozServer(region).url) return region;
}

export function sigNozStatus(server: McpServer | undefined, connected: boolean): IntegrationStatus {
  if (!server || !sigNozRegion(server)) return "none";
  if (!server.isEnabled) return "disabled";
  return connected ? "configured" : "partial";
}
