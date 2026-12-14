import { useQuery } from "@tanstack/react-query";
import { findSigNozServer, isSigNozRegion, sigNozRegion, sigNozStatus } from "@/lib/signoz";
import { useMcpOAuthStatus } from "./use-mcp-oauth";
import { useMcpServers } from "./use-mcp-servers";

const builtInRegions = ["us", "us2", "eu", "eu2", "in", "in2"];

export function useSigNozRegions(open: boolean) {
  const { data = builtInRegions } = useQuery({
    queryKey: ["signoz-regions"],
    enabled: open,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await fetch("https://api.signoz.cloud/v2/regions", {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal,
      });
      if (!response.ok) return builtInRegions;
      const result = await response.json();
      if (result?.status !== "success" || !Array.isArray(result.data)) return builtInRegions;
      const regions = new Set(builtInRegions);
      for (const entry of result.data) {
        if (isSigNozRegion(entry?.name)) regions.add(entry.name);
      }
      return [...regions];
    },
  });
  return data;
}

export function useSigNozConnection(enabled = true) {
  const servers = useMcpServers(undefined, enabled);
  const server = findSigNozServer(servers.data?.servers ?? []);
  const region = server && sigNozRegion(server);
  const auth = useMcpOAuthStatus(region && server?.isEnabled ? server.id : "", enabled);
  const error = servers.error ?? auth.error;
  const connected = !error && auth.data?.connected === true && auth.data.authMethod === "oauth";
  return {
    server,
    region,
    status: sigNozStatus(server, connected),
    loading: servers.isLoading || auth.isLoading,
    error,
  };
}
