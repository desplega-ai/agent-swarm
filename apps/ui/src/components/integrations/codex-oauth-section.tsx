import { AlertCircle, Check, Copy, Trash2 } from "lucide-react";
import { useState } from "react";
import { useConfigs, useDeleteConfigsBatch } from "@/api/hooks/use-config-api";
import { usePoolKeysSupport } from "@/api/hooks/use-pool-keys-support";
import { CodexAccountsList } from "@/components/onboarding/codex-accounts-list";
import { OAuthSection, OAuthSectionRow, OAuthStatusRow } from "@/components/shared/oauth-section";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { getConfig } from "@/lib/config";

// ---------------------------------------------------------------------------
// Codex ChatGPT OAuth section. The sign-in runs on the user's laptop, not in
// the browser. We surface:
//   1. An explainer
//   2. A copyable `codex-login` snippet auto-filled with the current API URL
//   3. Status derived from the global `codex_oauth` / `codex_oauth_<n>` rows
//   4. The stored ChatGPT accounts, each with Remove (`CodexAccountsList`).
//      An API older than `POOL_KEYS_MIN_VERSION` has no account routes: it
//      keeps one "Remove stored sign-in" button for the `codex_oauth` row.
// ---------------------------------------------------------------------------

const LEGACY_CODEX_OAUTH_KEY = "codex_oauth";

/** Global rows the CLI and the device flow write (`codex_oauth` is the legacy slot 0). */
const CODEX_SLOT_KEY = /^codex_oauth(_\d+)?$/i;

function resolveApiUrl(): string {
  // Prefer the configured API URL so the snippet works in multi-connection setups.
  const config = getConfig();
  if (config.apiUrl && config.apiUrl.trim().length > 0) return config.apiUrl;
  // Fallback: current origin (useful when served behind a reverse proxy).
  if (typeof window !== "undefined" && window.location?.origin) return window.location.origin;
  return "http://localhost:3013";
}

export function CodexOAuthSection() {
  const apiUrl = resolveApiUrl();
  const snippet = `npx @desplega.ai/agent-swarm codex-login --api-url ${apiUrl}`;

  const { data: configs, isLoading } = useConfigs({ scope: "global" });
  const accountsSupport = usePoolKeysSupport();
  const deleteBatch = useDeleteConfigsBatch();

  const { copied, copy } = useCopyToClipboard();
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  const isConfigured = !!configs?.some((c) => c.scope === "global" && CODEX_SLOT_KEY.test(c.key));
  const legacyRow =
    accountsSupport === "legacy" &&
    configs?.some((c) => c.key === LEGACY_CODEX_OAUTH_KEY && c.scope === "global");

  function handleClear() {
    if (!configs) return;
    deleteBatch.mutate({ configs, keys: [LEGACY_CODEX_OAUTH_KEY] });
    setConfirmClearOpen(false);
  }

  const handleCopy = () => copy(snippet);

  return (
    <div className="space-y-6">
      {/* The sign-in command, with this server's URL filled in. */}
      <OAuthSection title="Sign in">
        <div className="p-4 space-y-2">
          <p className="text-sm">
            Run this on your laptop. It opens the browser sign-in and stores the credentials
            encrypted in this swarm. Each sign-in adds one ChatGPT account.
          </p>
          <div className="flex items-start gap-2">
            <code className="flex-1 font-mono text-xs bg-muted px-3 py-2 rounded break-all">
              {snippet}
            </code>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleCopy}
              className="shrink-0"
            >
              {copied ? (
                <Check className="h-3.5 w-3.5 text-status-success-strong" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </div>
      </OAuthSection>

      {/* Status */}
      <OAuthSection title="Status">
        {isLoading ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-4 w-64" />
          </div>
        ) : (
          <OAuthStatusRow
            connected={isConfigured}
            label={isConfigured ? "Signed in" : "No account yet"}
            description={
              isConfigured ? "Codex workers load the credentials when they start." : undefined
            }
            actions={
              legacyRow ? (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive-outline"
                  onClick={() => setConfirmClearOpen(true)}
                  disabled={deleteBatch.isPending}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Remove stored sign-in
                </Button>
              ) : null
            }
          />
        )}
        {accountsSupport === "supported" ? (
          <OAuthSectionRow>
            <CodexAccountsList />
          </OAuthSectionRow>
        ) : null}
      </OAuthSection>

      {/* Non-ideal edge: if we can't list configs at all, warn. */}
      {!isLoading && !configs && (
        <Alert>
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>
            Unable to read global config. Check your API connection in the sidebar.
          </AlertDescription>
        </Alert>
      )}

      <AlertDialog open={confirmClearOpen} onOpenChange={setConfirmClearOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove the stored Codex sign-in?</AlertDialogTitle>
            <AlertDialogDescription>
              This deletes the <code className="font-mono">codex_oauth</code> row from the global
              config. Codex workers will lose ChatGPT-based access until you re-run{" "}
              <code className="font-mono">codex-login</code> from your laptop.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={handleClear}>
              Remove sign-in
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
