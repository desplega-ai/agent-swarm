import { AlertTriangle, ExternalLink, RefreshCw } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { isOnboardingOpen, useOnboarding } from "@/api/hooks/use-onboarding";
import { useTestConnection } from "@/api/hooks/use-status";
import { useResumeSetup } from "@/components/onboarding/use-resume-setup";
import { harnessLabel } from "@/components/shared/harness-cell";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useLeadCredentialIssue } from "@/hooks/use-lead-credential-issue";
import { CONFIGURATION_KEYS } from "@/lib/configuration-catalog";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";

const CREDENTIAL_DOCS_URL = "https://docs.agent-swarm.dev/docs/guides/harness-configuration";

export function LeadCredentialDialog() {
  const { state: currentUserState } = useCurrentUser();
  const { issue, refetch } = useLeadCredentialIssue();
  const testConnection = useTestConnection();
  const [dismissed, setDismissed] = useState(false);
  // While first-run setup is open, its AI Providers step is where keys go.
  const { data: onboarding } = useOnboarding();
  const setupOpen = isOnboardingOpen(onboarding);
  const { resume } = useResumeSetup();
  // Fixing a credential writes swarm config: only an admin can act on it.
  const canFix = useCan("config.write.any");

  if (!canFix || !issue) return null;

  const configurationKey = issue.missing.find((key) => CONFIGURATION_KEYS.includes(key));
  const configurationPath = configurationKey
    ? `/settings/configuration?search=${encodeURIComponent(configurationKey)}#setting-${encodeURIComponent(configurationKey)}`
    : `/agents/${issue.agentId}?tab=credentials`;
  const canRecheck = issue.provider !== null;
  const testResult = testConnection.data;
  const testError = testConnection.error;

  function handleRecheck() {
    if (!issue?.provider) return;
    testConnection.mutate(issue.provider, {
      onSettled: () => void refetch(),
    });
  }

  return (
    <Dialog
      open={!dismissed && currentUserState !== "needs-pick"}
      onOpenChange={(open) => {
        if (!open) setDismissed(true);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <div className="flex items-center gap-2 text-status-error-strong">
            <AlertTriangle className="size-5" aria-hidden="true" />
            <DialogTitle>Lead agent needs credentials</DialogTitle>
          </div>
          <DialogDescription>
            {issue.agentName} cannot start tasks until its{" "}
            {issue.provider ? harnessLabel(issue.provider) : "LLM"} credentials are set.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          {issue.missing.length > 0 && (
            <div className="rounded-md border border-status-error/30 bg-status-error/5 p-3">
              <p className="text-xs font-medium text-muted-foreground">Missing</p>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {issue.missing.map((key) => (
                  <code key={key} className="rounded bg-muted px-1.5 py-0.5 text-xs">
                    {key}
                  </code>
                ))}
              </div>
            </div>
          )}
          {issue.hint && <p className="text-muted-foreground">{issue.hint}</p>}
          {(testResult || testError) && (
            <output
              className={cn(
                "text-xs",
                testResult?.ok ? "text-status-success-strong" : "text-status-error-strong",
              )}
            >
              {testError instanceof Error
                ? testError.message
                : testResult?.ok
                  ? "The check passed. The lead can start tasks soon."
                  : testResult?.error || "The credentials are still missing."}
            </output>
          )}
          <a
            href={CREDENTIAL_DOCS_URL}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
          >
            Credential setup guide
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        </div>

        <DialogFooter>
          {canRecheck && (
            <Button
              type="button"
              variant="outline"
              onClick={handleRecheck}
              disabled={testConnection.isPending}
            >
              <RefreshCw className="size-4" aria-hidden="true" />
              {testConnection.isPending ? "Checking…" : "Check again"}
            </Button>
          )}
          {setupOpen ? (
            <Button
              type="button"
              onClick={() => {
                setDismissed(true);
                void resume("ai");
              }}
            >
              Set up AI providers
            </Button>
          ) : (
            <Button asChild onClick={() => setDismissed(true)}>
              <Link to={configurationPath}>
                {configurationKey ? "Open configuration" : "View credential details"}
              </Link>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
