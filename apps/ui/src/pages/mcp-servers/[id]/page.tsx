import { ArrowLeft, Trash2 } from "lucide-react";
import { useEffect } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";

import { useDeleteMcpServer, useMcpServer, useUpdateMcpServer } from "@/api/hooks";
import { MetaItems } from "@/components/shared/meta-items";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DetailPageBody,
  DetailPageRail,
  QuickStat,
  QuickStats,
  Relationship,
  Relationships,
} from "@/components/ui/detail-page-layout";
import { InfoRow } from "@/components/ui/info-row";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { readStringParam, useUrlSearchState } from "@/hooks/use-url-search-state";
import { formatRelativeTime } from "@/lib/utils";
import { McpOAuthPanel } from "./mcp-oauth-panel";

export default function McpServerDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { searchParams, setParam, setParams } = useUrlSearchState();
  const { data: server, isLoading } = useMcpServer(id!);
  const updateServer = useUpdateMcpServer();
  const deleteServer = useDeleteMcpServer();
  const oauthParam = searchParams.get("oauth");
  const tab = oauthParam
    ? "auth"
    : readStringParam(searchParams, "tab", "config") === "auth"
      ? "auth"
      : "config";

  useEffect(() => {
    if (!oauthParam) return;
    if (oauthParam === "success") {
      toast.success("OAuth connection established");
    } else if (oauthParam === "error") {
      const msg =
        searchParams.get("error_description") ||
        searchParams.get("error") ||
        "OAuth authorization failed";
      toast.error(msg);
    }
    setParams(
      { tab: "auth", oauth: "", error: "", error_description: "" },
      {
        defaultValues: { tab: "config" },
      },
    );
  }, [oauthParam, searchParams, setParams]);

  if (isLoading) {
    return (
      <div className="space-y-4" aria-busy="true">
        <Skeleton className="h-8 w-48" />
        <DetailPageBody
          main={<Skeleton className="h-64 w-full" />}
          rail={<Skeleton className="h-32 w-full" />}
        />
      </div>
    );
  }

  if (!server) {
    return <p className="text-muted-foreground">MCP server not found.</p>;
  }

  const handleToggleEnabled = () => {
    updateServer.mutate({ id: server.id, data: { isEnabled: !server.isEnabled } });
  };

  const handleDelete = () => {
    deleteServer.mutate(server.id, { onSuccess: () => navigate("/integrations/tools?tab=mcp") });
  };

  const envKeys = server.envConfigKeys ? server.envConfigKeys.split(",").map((k) => k.trim()) : [];
  const headerKeys = server.headerConfigKeys
    ? server.headerConfigKeys.split(",").map((k) => k.trim())
    : [];

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-hidden gap-3">
      <button
        type="button"
        onClick={() => navigate("/integrations/tools?tab=mcp")}
        className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground w-fit"
      >
        <ArrowLeft className="h-4 w-4" /> Back to MCP servers
      </button>

      <PageHeader
        className="shrink-0"
        /* The breadcrumb shows the server name, so only an exception shows here. */
        title={
          server.isEnabled ? (
            server.name
          ) : (
            <Badge
              variant="outline"
              size="tag"
              className="border-status-error/30 text-status-error-strong"
            >
              Disabled
            </Badge>
          )
        }
        description={server.description}
        action={
          <>
            <Button variant="outline" size="sm" onClick={handleToggleEnabled}>
              {server.isEnabled ? "Disable" : "Enable"}
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="destructive-outline" size="sm">
                  <Trash2 className="h-4 w-4 mr-1" /> Delete
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete MCP server "{server.name}"?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This will permanently delete the server and its linked script connections. All
                    agents will lose access to the server.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction variant="destructive" onClick={handleDelete}>
                    Delete
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        }
      />

      <DetailPageBody
        className="flex-1 min-h-0"
        main={
          <Tabs
            value={tab}
            onValueChange={(value) => setParam("tab", value, { defaultValue: "config" })}
            className="flex flex-col flex-1 min-h-0"
          >
            <TabsList className="shrink-0">
              <TabsTrigger value="config">Configuration</TabsTrigger>
              <TabsTrigger value="auth">Authentication</TabsTrigger>
            </TabsList>

            <TabsContent value="config" className="mt-4 overflow-y-auto space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">Transport</CardTitle>
                </CardHeader>
                <CardContent className="grid grid-cols-2 gap-4 text-sm">
                  <InfoRow label="Type">{server.transport}</InfoRow>
                  {server.transport === "stdio" && (
                    <>
                      <InfoRow label="Command">
                        <p className="font-mono text-xs">{server.command || "Not set"}</p>
                      </InfoRow>
                      {server.args && (
                        <InfoRow label="Arguments" className="col-span-2">
                          <p className="font-mono text-xs">{server.args}</p>
                        </InfoRow>
                      )}
                    </>
                  )}
                  {(server.transport === "http" || server.transport === "sse") && (
                    <>
                      <InfoRow label="URL" className="col-span-2">
                        <p className="font-mono text-xs break-all">{server.url || "Not set"}</p>
                      </InfoRow>
                      {server.headers && (
                        <InfoRow label="Headers" className="col-span-2">
                          <pre className="font-mono text-xs bg-muted p-2 rounded mt-1 whitespace-pre-wrap">
                            {server.headers}
                          </pre>
                        </InfoRow>
                      )}
                    </>
                  )}
                </CardContent>
              </Card>

              {(envKeys.length > 0 || headerKeys.length > 0) && (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-sm">Secrets</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-4 text-sm">
                    {envKeys.length > 0 && (
                      <InfoRow label="Environment config keys">
                        <MetaItems className="font-mono text-xs" items={envKeys} />
                      </InfoRow>
                    )}
                    {headerKeys.length > 0 && (
                      <InfoRow label="Header config keys">
                        <MetaItems className="font-mono text-xs" items={headerKeys} />
                      </InfoRow>
                    )}
                  </CardContent>
                </Card>
              )}
            </TabsContent>

            <TabsContent value="auth" className="mt-4 overflow-y-auto space-y-4">
              <McpOAuthPanel server={server} />
            </TabsContent>
          </Tabs>
        }
        rail={
          <DetailPageRail>
            <QuickStats>
              <QuickStat label="ID" value={server.id} mono />
              <QuickStat label="Version" value={server.version} />
              <QuickStat label="Scope" value={<span className="capitalize">{server.scope}</span>} />
              <QuickStat label="Created" value={formatRelativeTime(server.createdAt)} />
              <QuickStat label="Updated" value={formatRelativeTime(server.lastUpdatedAt)} />
            </QuickStats>

            {server.ownerAgentId && (
              <Relationships>
                <Relationship label="Owner agent" to={`/agents/${server.ownerAgentId}`}>
                  <span className="font-mono">{server.ownerAgentId.slice(0, 8)}…</span>
                </Relationship>
              </Relationships>
            )}
          </DetailPageRail>
        }
      />
    </div>
  );
}
