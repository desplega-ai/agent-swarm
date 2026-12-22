import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { useAgents } from "@/api/hooks/use-agents";
import { useStartMcpOAuthConnect } from "@/api/hooks/use-mcp-oauth";
import {
  useAgentMcpServers,
  useCreateMcpServer,
  useInstallMcpServer,
} from "@/api/hooks/use-mcp-servers";
import { useSigNozConnection, useSigNozRegions } from "@/api/hooks/use-signoz";
import { OAuthSection, OAuthSectionRow, OAuthStatusRow } from "@/components/shared/oauth-section";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { sigNozServer } from "@/lib/signoz";

export function SigNozSection() {
  return (
    <>
      <SigNozCloudSection />
      <OAuthSection title="Self-hosted SigNoz">
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <p className="text-sm text-muted-foreground">
            Use the /mcp URL of your own SigNoz MCP server.
          </p>
          <Button asChild variant="outline" size="sm">
            <Link to="/integrations/tools?tab=mcp&new=1&name=signoz-self-hosted&transport=http">
              Add MCP server
            </Link>
          </Button>
        </div>
      </OAuthSection>
    </>
  );
}

function SigNozCloudSection() {
  const { server, region, status, loading, error } = useSigNozConnection();
  const [pickerOpen, setPickerOpen] = useState(false);
  const regions = useSigNozRegions(pickerOpen);
  const [selection, setSelection] = useState("");
  const selectedRegion = regions.find((r) => r === selection);
  const [params] = useSearchParams();
  const create = useCreateMcpServer();
  const authorize = useStartMcpOAuthConnect();
  const busy = create.isPending || authorize.isPending || authorize.isSuccess;

  async function connect() {
    try {
      const targetRegion = region ?? selectedRegion;
      if (!targetRegion) return;
      const target = server ?? (await create.mutateAsync(sigNozServer(targetRegion))).server;
      const { providerUrl } = await authorize.mutateAsync({
        mcpServerId: target.id,
        options: { redirect: window.location.origin + window.location.pathname },
      });
      if (new URL(providerUrl).origin !== new URL(sigNozServer(targetRegion).url).origin) {
        throw new Error("Unexpected SigNoz authorization host. Check the MCP server settings.");
      }
      window.location.href = providerUrl;
    } catch (err) {
      authorize.reset();
      toast.error(err instanceof Error ? err.message : "Could not connect to SigNoz");
    }
  }

  if (loading) return <Skeleton className="h-28" />;
  if (error)
    return (
      <Alert variant="destructive">
        <AlertDescription>{error.message}</AlertDescription>
      </Alert>
    );

  const conflict = server && !region;
  const connected = status === "configured";
  const canConnect = !conflict && !connected && status !== "disabled";
  let description =
    "Find your region in SigNoz under Settings → Ingestion. Enter your workspace URL and service account API key on the SigNoz authorization page.";
  if (conflict) {
    description = "Another MCP server already uses the name signoz. Review it before continuing.";
  } else if (status === "disabled") {
    description = "Enable the MCP server to use SigNoz.";
  } else if (connected) {
    description =
      "Agents with this server installed share the SigNoz service account’s permissions.";
  } else if (server?.installCount === 0) {
    description =
      "Deleting this server also deletes linked script connections. Check them before choosing Manage server → Delete, then return here to select another region.";
  }
  return (
    <OAuthSection title="SigNoz Cloud">
      <OAuthStatusRow
        connected={connected}
        label={region ? <span className="break-all">{server?.url}</span> : "Connect with OAuth"}
        description={description}
        actions={
          server && (
            <Button asChild variant="outline" size="sm">
              <Link
                to={`/integrations/tools/mcp-servers/${server.id}${conflict ? "" : "?tab=auth"}`}
              >
                Manage server
              </Link>
            </Button>
          )
        }
      />
      {connected && server && <InstallForAgent serverId={server.id} />}
      {canConnect && (
        <OAuthSectionRow>
          {params.get("oauth") === "error" && (
            <p role="alert" className="text-sm text-destructive">
              SigNoz authorization failed. Check your region and credentials, then try again.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {!server && (
              <Select
                value={selection}
                onValueChange={setSelection}
                onOpenChange={setPickerOpen}
                disabled={busy}
              >
                <SelectTrigger aria-label="SigNoz Cloud region">
                  <SelectValue placeholder="Select region" />
                </SelectTrigger>
                <SelectContent>
                  {regions.map((r) => (
                    <SelectItem value={r} key={r}>
                      {r.toUpperCase()}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <Button
              size="sm"
              disabled={!server && !selectedRegion}
              status={busy ? "loading" : "idle"}
              onClick={connect}
            >
              Connect SigNoz
            </Button>
          </div>
        </OAuthSectionRow>
      )}
    </OAuthSection>
  );
}

// These adapters load the agent's installed HTTP servers in addition to the swarm MCP.
const installedMcpHarnesses = new Set([
  "claude",
  "codex",
  "pi",
  "opencode",
  "antigravity",
  "acp",
  "fx",
  "grok",
  "vibe",
]);

function InstallForAgent({ serverId }: { serverId: string }) {
  const [agentId, setAgentId] = useState("");
  const agents = useAgents();
  const agent = agents.data?.find((a) => a.id === agentId);
  const harness = agent?.harnessProvider ?? agent?.provider;
  const supported = !!harness && installedMcpHarnesses.has(harness);
  const installed = useAgentMcpServers(agentId, supported);
  const install = useInstallMcpServer();
  const active = installed.data?.servers.filter((s) => s.name === "signoz" && s.isActive);
  const conflict = active?.some((s) => s.id !== serverId);
  const installedHere = !conflict && active?.some((s) => s.id === serverId);
  const error = agents.error ?? installed.error;
  if (agents.data?.length === 0) {
    return <OAuthSectionRow>Create an agent to install SigNoz.</OAuthSectionRow>;
  }
  return (
    <OAuthSectionRow>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={agentId} onValueChange={setAgentId} disabled={install.isPending}>
          <SelectTrigger aria-label="Agent" className="max-w-full">
            <SelectValue placeholder="Select agent" />
          </SelectTrigger>
          <SelectContent>
            {agents.data?.map((agent) => (
              <SelectItem key={agent.id} value={agent.id}>
                {agent.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          size="sm"
          disabled={!supported || !installed.data || conflict || installedHere || !!error}
          status={install.isPending ? "loading" : "idle"}
          onClick={() =>
            install.mutate(
              { serverId, agentId },
              {
                onSuccess: () =>
                  toast.success("SigNoz installed. Start a new task to verify the connection."),
                onError: (err) => toast.error(err.message),
              },
            )
          }
        >
          {installedHere ? "Installed" : "Install"}
        </Button>
      </div>
      {harness === "acp" && (
        <p className="text-sm text-muted-foreground">
          The ACP target must support HTTP MCP servers to use SigNoz.
        </p>
      )}
      {agent && !supported && (
        <p role="alert" className="text-sm">
          {harness
            ? "This agent’s harness doesn’t load installed MCP servers. Choose another agent."
            : "This agent hasn’t reported its harness yet. Start the worker or choose another agent."}
        </p>
      )}
      {conflict && (
        <p role="alert" className="text-sm">
          This agent already has a different MCP server named signoz.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error.message}
        </p>
      )}
    </OAuthSectionRow>
  );
}
