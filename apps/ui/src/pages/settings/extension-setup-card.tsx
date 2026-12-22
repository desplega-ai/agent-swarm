import { Link } from "react-router-dom";
import { toast } from "sonner";
import { useRunExtensionSetup } from "@/api/hooks/use-extensions";
import type { AgentTaskStatus, ApprovalRequestStatus, ExtensionSetupState } from "@/api/types";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { InfoRow } from "@/components/ui/info-row";
import { useCan } from "@/lib/use-can";

/** The setup task of an extension, its approval request, and the way to run it again. */
export function ExtensionSetupCard({
  extensionId,
  setup,
}: {
  extensionId: string;
  setup: ExtensionSetupState;
}) {
  const canRun = useCan("extension.activate");
  const run = useRunExtensionSetup(extensionId);
  const { task, approval } = setup;

  return (
    <Card className="max-sm:gap-4 max-sm:py-4" data-testid="extension-setup">
      <CardHeader className="max-sm:px-4">
        <CardTitle>Setup</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 max-sm:px-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <InfoRow label="Setup task">
            {task ? (
              <span className="flex flex-wrap items-center gap-2">
                <StatusBadge status={task.status as AgentTaskStatus} />
                <Link className="text-xs underline" to={`/tasks/${task.id}`}>
                  Open task
                </Link>
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">Not started</span>
            )}
          </InfoRow>
          <InfoRow label="Approval">
            {approval ? (
              <span className="flex flex-wrap items-center gap-2">
                <StatusBadge status={approval.status as ApprovalRequestStatus} />
                <Link
                  className="text-xs underline break-all"
                  to={`/approval-requests/${approval.id}`}
                >
                  {approval.title}
                </Link>
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">None requested</span>
            )}
          </InfoRow>
        </div>
        {setup.canRunAgain && canRun && (
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={run.isPending}
              onClick={() => run.mutate(undefined, { onError: (err) => toast.error(err.message) })}
            >
              {task ? "Run setup again" : "Run setup"}
            </Button>
            <span className="text-xs text-muted-foreground">The Lead gets a new setup task.</span>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
