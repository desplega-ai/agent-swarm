import { Power } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { useExtension, useRunExtensionSetup } from "@/api/hooks/use-extensions";
import type { AgentTaskStatus, ExtensionBundle } from "@/api/types";
import { AlertCallout, type AlertCalloutTone } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
import { TERMINAL_STATUSES } from "@/lib/task-activity";
import { useCan } from "@/lib/use-can";
import type { InstalledPackage, MarketplacePackage } from "./marketplace-data";
import { TOAST_PLACE, usePackageToggle } from "./package-parts";

interface SetupStep {
  tone: AlertCalloutTone;
  title: string;
  text: ReactNode;
  link?: { to: string; label: string };
}

/** What the setup of an extension that is on waits for. Null when there is nothing to say. */
function setupStep(
  { extension, setupState }: ExtensionBundle,
  /** Other people may not see the task of the Lead. */
  mayOpenTask: boolean,
): SetupStep | null {
  if (!setupState) return null;
  const { task, approval, canRunAgain } = setupState;
  const script = extension.setupScript;
  const openTask =
    task && mayOpenTask ? { to: `/tasks/${task.id}`, label: "Open task" } : undefined;
  if (script?.status === "failed") {
    return {
      tone: "error",
      title: "The setup script failed",
      text: script.error ?? "Run the setup again, or see the run log in Manage.",
    };
  }
  if (script?.status === "running" && !canRunAgain) {
    return { tone: "active", title: "The setup script runs now", text: "It takes a moment." };
  }
  if (approval?.status === "pending") {
    return {
      tone: "warning",
      title: "The setup waits for an approval",
      text: approval.title,
      link: { to: `/approval-requests/${approval.id}`, label: "Open approval" },
    };
  }
  if (task && !TERMINAL_STATUSES.has(task.status as AgentTaskStatus)) {
    return {
      tone: "active",
      title: "The Lead sets it up now",
      text: "It can ask for your approval before it finishes. This page then shows the request.",
      link: openTask,
    };
  }
  if (!canRunAgain) return null;
  if (!task) {
    return {
      tone: "warning",
      title: "The setup did not start",
      text: "It does not work fully until the setup is done.",
    };
  }
  return {
    tone: "warning",
    title: "The setup did not finish",
    text: ["cancelled", "timeout"].includes(approval?.status ?? "")
      ? "Nobody answered the approval request."
      : "The task of the Lead ended before the setup was done.",
    link: openTask,
  };
}

/** What an installed extension waits for: somebody turns it on, or its setup moves on. */
export function NextStep({
  pkg,
  installed,
}: {
  pkg: MarketplacePackage;
  installed: InstalledPackage;
}) {
  const mayChange = useCan("extension.activate");
  const { data } = useExtension(installed.id);
  const { toggle, pending } = usePackageToggle(pkg, installed);
  const run = useRunExtensionSetup(installed.id);

  if (!installed.enabled) {
    return (
      <AlertCallout
        tone="info"
        role="note"
        title="It is installed, and off"
        action={
          mayChange ? (
            <Button type="button" size="sm" disabled={pending} onClick={() => toggle(true)}>
              <Power />
              Turn it on
            </Button>
          ) : undefined
        }
      >
        {mayChange
          ? "It does nothing until you turn it on."
          : "It does nothing until an admin turns it on."}
      </AlertCallout>
    );
  }
  const step = data ? setupStep(data, mayChange) : null;
  if (!step) return null;
  const runAgain = mayChange && data?.setupState?.canRunAgain;
  return (
    <AlertCallout
      tone={step.tone}
      role="note"
      title={step.title}
      action={
        step.link || runAgain ? (
          <span className="flex flex-wrap gap-2">
            {step.link ? (
              <Button type="button" size="sm" variant="outline" asChild>
                <Link to={step.link.to}>{step.link.label}</Link>
              </Button>
            ) : null}
            {runAgain ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={run.isPending}
                onClick={() =>
                  run.mutate(undefined, {
                    onError: (err) => toast.error(err.message, TOAST_PLACE),
                  })
                }
              >
                Run setup
              </Button>
            ) : null}
          </span>
        ) : undefined
      }
    >
      <span className="break-words">{step.text}</span>
    </AlertCallout>
  );
}
