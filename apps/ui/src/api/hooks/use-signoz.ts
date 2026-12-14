import { findSigNozServer, sigNozRegion, sigNozStatus } from "@/lib/signoz";
import { useMcpOAuthStatus } from "./use-mcp-oauth";
import { useMcpServers } from "./use-mcp-servers";

export function useSigNozConnection(enabled = true) {
  const servers = useMcpServers(undefined, enabled);
  const server = findSigNozServer(servers.data?.servers ?? []);
  const region = server && sigNozRegion(server);
  const auth = useMcpOAuthStatus(region && server?.isEnabled ? server.id : "", enabled);
  return {
    server,
    region,
    status: sigNozStatus(server, auth.data?.connected === true && auth.data.authMethod === "oauth"),
    loading: servers.isLoading || auth.isLoading,
    error: servers.error ?? auth.error,
  };
}
