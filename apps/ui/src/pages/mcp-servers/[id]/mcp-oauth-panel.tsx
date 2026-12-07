import { AlertCircle, CheckCircle2, RefreshCw, XCircle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import {
  useDisconnectMcpOAuth,
  useMcpOAuthMetadata,
  useMcpOAuthStatus,
  useRefreshMcpOAuth,
  useRegisterMcpOAuthManualClient,
  useStartMcpOAuthConnect,
} from "@/api/hooks";
import type { McpOAuthStatus, McpServer } from "@/api/types";
import { SecretInput } from "@/components/shared/secret-input";
import { AlertCallout } from "@/components/ui/alert-callout";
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
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { InfoRow } from "@/components/ui/info-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SettingsRow } from "@/components/ui/settings-row";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelativeTime } from "@/lib/utils";

function AuthMethodBadge({ method }: { method: McpServer["authMethod"] }) {
  const colors: Record<string, string> = {
    static: "border-status-neutral/30 text-status-neutral-strong",
    oauth: "border-action-delegate-to-agent/30 text-action-delegate-to-agent",
    auto: "border-action-raw-llm/30 text-action-raw-llm",
  };
  return (
    <Badge variant="outline" size="tag" className={`${colors[method] || ""}`}>
      {method}
    </Badge>
  );
}

function OAuthStatusBadge({ status }: { status: McpOAuthStatus }) {
  const colors: Record<McpOAuthStatus, string> = {
    connected: "border-status-success/30 text-status-success-strong",
    expired: "border-status-active/30 text-status-active-strong",
    revoked: "border-status-neutral/30 text-status-neutral-strong",
    error: "border-status-error/30 text-status-error-strong",
  };
  return (
    <Badge variant="outline" size="tag" className={`${colors[status] || ""}`}>
      {status}
    </Badge>
  );
}

interface ManualClientDialogProps {
  mcpServerId: string;
}

function ManualClientDialog({ mcpServerId }: ManualClientDialogProps) {
  const [open, setOpen] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [authorizeUrl, setAuthorizeUrl] = useState("");
  const [tokenUrl, setTokenUrl] = useState("");
  const [issuer, setIssuer] = useState("");
  const [scopes, setScopes] = useState("");
  const register = useRegisterMcpOAuthManualClient();

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!clientId) {
      toast.error("Client ID is required");
      return;
    }
    register.mutate(
      {
        mcpServerId,
        data: {
          clientId,
          clientSecret: clientSecret || undefined,
          authorizeUrl: authorizeUrl || undefined,
          tokenUrl: tokenUrl || undefined,
          authorizationServerIssuer: issuer || undefined,
          scopes: scopes
            ? scopes
                .split(/[\s,]+/)
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined,
        },
      },
      {
        onSuccess: () => {
          toast.success("Manual OAuth client registered");
          setOpen(false);
        },
        onError: (err: Error) => toast.error(err.message),
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          Register manual client
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-lg">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>Register OAuth client manually</DialogTitle>
            <DialogDescription>
              Use this if the provider does not support Dynamic Client Registration (DCR). You must
              register your redirect URI with the provider as shown in the authorize URL the swarm
              opens.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-4">
            <SettingsRow label="Client ID" htmlFor="oauth-client-id" required className="space-y-1">
              <Input
                id="oauth-client-id"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                required
              />
            </SettingsRow>
            <SettingsRow label="Client secret" htmlFor="oauth-client-secret" className="space-y-1">
              <SecretInput
                id="oauth-client-secret"
                value={clientSecret}
                onChange={setClientSecret}
                autoComplete="new-password"
                placeholder="(optional for public clients)"
              />
            </SettingsRow>
            <SettingsRow
              label="Authorization server issuer"
              htmlFor="oauth-issuer"
              className="space-y-1"
            >
              <Input
                id="oauth-issuer"
                value={issuer}
                onChange={(e) => setIssuer(e.target.value)}
                placeholder="https://auth.example.com"
              />
            </SettingsRow>
            <SettingsRow label="Authorize URL" htmlFor="oauth-authorize-url" className="space-y-1">
              <Input
                id="oauth-authorize-url"
                value={authorizeUrl}
                onChange={(e) => setAuthorizeUrl(e.target.value)}
                placeholder="https://auth.example.com/oauth/authorize"
              />
            </SettingsRow>
            <SettingsRow label="Token URL" htmlFor="oauth-token-url" className="space-y-1">
              <Input
                id="oauth-token-url"
                value={tokenUrl}
                onChange={(e) => setTokenUrl(e.target.value)}
                placeholder="https://auth.example.com/oauth/token"
              />
            </SettingsRow>
            <SettingsRow label="Scopes" htmlFor="oauth-scopes" className="space-y-1">
              <Input
                id="oauth-scopes"
                value={scopes}
                onChange={(e) => setScopes(e.target.value)}
                placeholder="read write (space- or comma-separated)"
              />
            </SettingsRow>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={register.isPending}>
              {register.isPending ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function McpOAuthPanel({ server }: { server: McpServer }) {
  const supportsOAuth = server.transport === "http" || server.transport === "sse";
  const enabled = supportsOAuth;
  const {
    data: statusData,
    isLoading: statusLoading,
    error: statusError,
  } = useMcpOAuthStatus(server.id, enabled);
  const { data: metadata, error: metadataError } = useMcpOAuthMetadata(server.id, enabled);
  const refresh = useRefreshMcpOAuth();
  const disconnect = useDisconnectMcpOAuth();
  const startConnect = useStartMcpOAuthConnect();
  // null until the user changes a box: the server's default set applies.
  const [pickedScopes, setPickedScopes] = useState<string[] | null>(null);

  if (!supportsOAuth) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-sm flex items-center gap-2">
            Authentication
            <AuthMethodBadge method={server.authMethod} />
          </CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          OAuth 2.0 is only available for <code className="font-mono">http</code> and{" "}
          <code className="font-mono">sse</code> transports. This server uses{" "}
          <code className="font-mono">{server.transport}</code>, so credentials should be supplied
          via env/header config keys.
        </CardContent>
      </Card>
    );
  }

  const availableScopes =
    metadata?.requiresOAuth === false ? [] : (metadata?.availableScopes ?? []);
  // A manually registered client keeps the scopes it was registered with.
  const showScopePicker =
    availableScopes.length > 0 && statusData?.token?.clientSource !== "manual";
  const selectedScopes = pickedScopes ?? metadata?.scopes ?? [];
  const toggleScope = (scope: string, checked: boolean) =>
    // Keep the provider's order so the request reads the same on every connect.
    setPickedScopes(
      availableScopes.filter((s) => (s === scope ? checked : selectedScopes.includes(s))),
    );

  const handleConnect = () => {
    const redirect = `${window.location.origin}${window.location.pathname}`;
    startConnect.mutate(
      {
        mcpServerId: server.id,
        // Untouched boxes send nothing, so the server applies the same default they show.
        options: {
          redirect,
          scopes: (showScopePicker && pickedScopes?.join(" ")) || undefined,
        },
      },
      {
        onSuccess: ({ providerUrl }) => {
          window.location.href = providerUrl;
        },
        onError: (err: Error) => toast.error(err.message),
      },
    );
  };

  const handleRefresh = () => {
    refresh.mutate(server.id, {
      onSuccess: () => toast.success("Token refreshed"),
      onError: (err: Error) => toast.error(err.message),
    });
  };

  const handleDisconnect = () => {
    disconnect.mutate(server.id, {
      onSuccess: () => toast.success("OAuth disconnected"),
      onError: (err: Error) => toast.error(err.message),
    });
  };

  const token = statusData?.token ?? null;
  const connected = statusData?.connected ?? false;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm flex items-center gap-2">
          Authentication
          <AuthMethodBadge method={server.authMethod} />
          {token && <OAuthStatusBadge status={token.status} />}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {statusLoading ? (
          <Skeleton className="h-24 w-full" />
        ) : statusError ? (
          <AlertCallout tone="error" icon={AlertCircle}>
            {(statusError as Error).message}
          </AlertCallout>
        ) : (
          <div className="grid grid-cols-2 gap-4">
            <InfoRow label="Status">
              <p className="flex items-center gap-2 mt-0.5">
                {connected ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5 text-status-success-strong" />
                    Connected
                  </>
                ) : token ? (
                  <>
                    <AlertCircle className="h-3.5 w-3.5 text-status-active-strong" />
                    {token.status}
                  </>
                ) : (
                  <>
                    <XCircle className="h-3.5 w-3.5 text-muted-foreground" />
                    Not connected
                  </>
                )}
              </p>
            </InfoRow>
            {token?.expiresAt && (
              <InfoRow label="Expires">{formatRelativeTime(token.expiresAt)}</InfoRow>
            )}
            {token?.scope && (
              <InfoRow label="Scopes" className="col-span-2">
                <p className="font-mono text-xs break-all">{token.scope}</p>
              </InfoRow>
            )}
            {token?.authorizationServerIssuer && (
              <InfoRow label="Issuer" className="col-span-2">
                <p className="font-mono text-xs break-all">{token.authorizationServerIssuer}</p>
              </InfoRow>
            )}
            {token?.resourceUrl && (
              <InfoRow label="Resource" className="col-span-2">
                <p className="font-mono text-xs break-all">{token.resourceUrl}</p>
              </InfoRow>
            )}
            {token?.clientSource && (
              <InfoRow label="Client source">
                <p className="capitalize">{token.clientSource}</p>
              </InfoRow>
            )}
            {token?.lastRefreshedAt && (
              <InfoRow label="Last refreshed">{formatRelativeTime(token.lastRefreshedAt)}</InfoRow>
            )}
            {token && (
              <InfoRow label="Refresh token">{token.hasRefreshToken ? "Held" : "None"}</InfoRow>
            )}
          </div>
        )}

        {connected && token && !token.hasRefreshToken && (
          <AlertCallout tone="active" icon={AlertCircle} title="This connection will not renew">
            The provider issued no refresh token, so this server needs reconnecting
            {token.expiresAt
              ? ` at ${new Date(token.expiresAt).toLocaleString()}`
              : " when its token expires"}
            .
            {availableScopes.includes("offline_access") &&
              " Reconnect with offline_access selected to stay connected."}
          </AlertCallout>
        )}

        {token?.lastErrorMessage && (
          <AlertCallout tone="active" icon={AlertCircle} title="Last error">
            {token.lastErrorMessage}
          </AlertCallout>
        )}

        {metadataError && !token && (
          <p className="text-xs text-muted-foreground">
            Discovery metadata unavailable: {(metadataError as Error).message}. You can still
            register a manual client below.
          </p>
        )}

        {metadata?.requiresOAuth === false && (
          <p className="text-xs text-muted-foreground">
            This server's Protected Resource Metadata indicates OAuth is not required.
          </p>
        )}

        {showScopePicker && (
          <fieldset className="space-y-2">
            <legend className="text-xs text-muted-foreground">
              Scopes to request on {connected ? "reconnect" : "connect"}
            </legend>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {availableScopes.map((scope) => (
                <div key={scope} className="flex items-center gap-2">
                  <Checkbox
                    id={`oauth-scope-${scope}`}
                    checked={selectedScopes.includes(scope)}
                    onCheckedChange={(checked) => toggleScope(scope, checked === true)}
                  />
                  <Label htmlFor={`oauth-scope-${scope}`} className="font-mono text-xs">
                    {scope}
                  </Label>
                  {scope === "offline_access" && (
                    <span className="text-xs text-muted-foreground">needed to stay connected</span>
                  )}
                </div>
              ))}
            </div>
          </fieldset>
        )}

        <div className="flex flex-wrap gap-2 pt-1">
          <Button
            size="sm"
            onClick={handleConnect}
            disabled={
              refresh.isPending ||
              disconnect.isPending ||
              (showScopePicker && pickedScopes?.length === 0)
            }
            // Stays loading after success while the browser leaves for the provider.
            status={startConnect.isPending || startConnect.isSuccess ? "loading" : "idle"}
          >
            {connected ? "Reconnect" : "Connect"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={handleRefresh}
            disabled={!token?.hasRefreshToken}
            status={refresh.isPending ? "loading" : refresh.isSuccess ? "success" : "idle"}
            successLabel="Refreshed"
            onStatusChange={refresh.reset}
          >
            <RefreshCw className="h-3.5 w-3.5 mr-1" />
            Refresh now
          </Button>
          {token && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button size="sm" variant="destructive-outline" disabled={disconnect.isPending}>
                  Revoke
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Revoke OAuth connection?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This removes the stored access and refresh tokens. The server will be unable to
                    call this MCP until a new connection is established.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={handleDisconnect}>Revoke</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
          <ManualClientDialog mcpServerId={server.id} />
        </div>
      </CardContent>
    </Card>
  );
}
