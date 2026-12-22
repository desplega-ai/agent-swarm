import { Ban, Eye, Pencil, Zap } from "lucide-react";
import type { ReactNode } from "react";
import { CodeViewer } from "@/components/shared/code-viewer";
import {
  ResponsiveOverlay,
  ResponsiveOverlayContent,
  useOverlayKind,
} from "@/components/shared/responsive-overlay";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Badge } from "@/components/ui/badge";
import { DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { type HookDecisionTone, hookExample } from "./hook-examples";
import type { MarketplacePackage } from "./marketplace-data";
import { type PackageHook, UNKNOWN_HOOK_EVENT } from "./package-content";

const SMALL_CAPS =
  "font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-muted-foreground";

type CapabilityTone = "block" | "change" | "observe";

interface HookEventInfo {
  /** When the hook runs, in plain words. */
  when: string;
  can: string;
  capabilities: CapabilityTone[];
}

const BOTH: CapabilityTone[] = ["block", "change"];

/** What the server lets a hook do on each event (`SwarmEventMap` and its dispatch sites). */
const HOOK_EVENTS: Record<string, HookEventInfo> = {
  "pre.slack.route": {
    when: "When a Slack message is routed",
    can: "Can block the message or change the agent",
    capabilities: BOTH,
  },
  "pre.chat.route": {
    when: "When a chat message is routed",
    can: "Can block the message or change its route",
    capabilities: BOTH,
  },
  "pre.task.create": {
    when: "Before a task is created",
    can: "Can block or change it",
    capabilities: BOTH,
  },
  "pre.task.followUp": {
    when: "Before a follow-up task is created",
    can: "Can block or change it",
    capabilities: BOTH,
  },
  "pre.task.steer": {
    when: "Before a message steers a running task",
    can: "Can block or change it",
    capabilities: BOTH,
  },
  "pre.tool.call": {
    when: "Before an agent calls a tool",
    can: "Can block the call or change its arguments",
    capabilities: BOTH,
  },
  "pre.heartbeat.remediate": {
    when: "Before the heartbeat repairs a stalled task",
    can: "Can block or change the repair",
    capabilities: BOTH,
  },
  "pre.schedule.fire": {
    when: "Before a schedule fires",
    can: "Can block it, cannot change it",
    capabilities: ["block"],
  },
  "pre.memory.write": {
    when: "Before a memory is written",
    can: "Can block it, cannot change it",
    capabilities: ["block"],
  },
  "pre.credential.select": {
    when: "When a credential is selected for an agent",
    can: "Can remove candidates, cannot block",
    capabilities: ["change"],
  },
  "post.task.completed": {
    when: "After a task completes",
    can: "Cannot block",
    capabilities: ["observe"],
  },
  "post.task.failed": {
    when: "After a task fails",
    can: "Cannot block",
    capabilities: ["observe"],
  },
};

/** The words for an event. An event that this dashboard does not know shows its own name. */
export function hookEventInfo(event: string): HookEventInfo {
  if (event === UNKNOWN_HOOK_EVENT) {
    return {
      when: "Hook code",
      can: "This dashboard cannot read its events from the code",
      capabilities: [],
    };
  }
  return (
    (Object.hasOwn(HOOK_EVENTS, event) ? HOOK_EVENTS[event] : undefined) ??
    (event.startsWith("post.")
      ? { when: event, can: "Cannot block", capabilities: ["observe"] }
      : // A `pre` event that this dashboard does not know: it claims nothing about it.
        { when: event, can: "Runs before the event", capabilities: [] })
  );
}

const CAPABILITY_LABELS: Record<CapabilityTone, string> = {
  block: "Can block",
  change: "Can change",
  observe: "Observe only",
};

/** Quiet 32 px square icon tile for a hook row and preview header. */
export function HookKindTile({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&>svg]:size-4",
        className,
      )}
    >
      <Zap strokeWidth={1.75} />
    </span>
  );
}

function CapabilityBadge({ tone }: { tone: CapabilityTone }) {
  const Icon = tone === "block" ? Ban : tone === "change" ? Pencil : Eye;
  const toneClass =
    tone === "block"
      ? "border-status-error/40 bg-status-error/10 text-status-error-strong"
      : tone === "change"
        ? "border-status-active/45 bg-status-active/15 text-status-active-strong"
        : "border-border bg-muted text-muted-foreground";

  return (
    <Badge variant="outline" size="tag" className={toneClass}>
      <Icon aria-hidden="true" />
      {CAPABILITY_LABELS[tone]}
    </Badge>
  );
}

function DecisionBadge({ label, tone }: { label: string; tone: HookDecisionTone }) {
  const toneClass =
    tone === "block"
      ? "border-status-error/40 bg-status-error/10 text-status-error-strong"
      : tone === "modify"
        ? "border-status-active/45 bg-status-active/15 text-status-active-strong"
        : tone === "allow"
          ? "border-status-success/40 bg-status-success/10 text-status-success-strong"
          : "border-status-info/40 bg-status-info/10 text-status-info-strong";

  return (
    <Badge variant="outline" size="tag" className={toneClass}>
      {label}
    </Badge>
  );
}

function ExampleCodeBlock({
  title,
  badge,
  code,
}: {
  title: string;
  badge?: ReactNode;
  code: string;
}) {
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5">
        <span className={SMALL_CAPS}>{title}</span>
        {badge}
      </div>
      <pre className="m-0 overflow-x-auto whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function HookPreviewBody({
  hook,
  pkg,
  error,
}: {
  hook: PackageHook;
  pkg: MarketplacePackage;
  error?: string;
}) {
  const touch = useOverlayKind() === "drawer";
  const info = hookEventInfo(hook.event);
  // An example describes the hook code of this release. It shows only next to that code.
  const example =
    pkg.origin === "built-in" && hook.bundled ? hookExample(pkg.name, hook.event) : undefined;
  const summary = example?.description ?? hook.summary;
  const known = hook.event !== UNKNOWN_HOOK_EVENT;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <DialogHeader className={cn("min-w-0 gap-3 text-left", !touch && "px-6 pt-6")}>
        <div className={cn("flex items-start gap-3", !touch && "pr-8")}>
          <HookKindTile className="mt-0.5" />
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-base leading-6">{info.when}</DialogTitle>
            <DialogDescription className="text-xs leading-5">Hook · {pkg.title}</DialogDescription>
          </div>
        </div>
      </DialogHeader>

      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto py-4",
          !touch && "px-6 pb-6",
        )}
      >
        <div className="flex shrink-0 flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          <div className="flex flex-col gap-2 p-4">
            <span className={SMALL_CAPS}>When it runs</span>
            <div className="flex flex-wrap items-center gap-2">
              {known ? (
                <code className="rounded bg-muted px-2 py-0.5 font-mono text-xs font-semibold text-foreground">
                  {hook.event}
                </code>
              ) : null}
              {info.capabilities.map((tone) => (
                <CapabilityBadge key={tone} tone={tone} />
              ))}
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
              {info.when}. {info.can}.
            </p>
          </div>
          {summary ? (
            <div className="flex flex-col gap-1.5 p-4">
              <span className={SMALL_CAPS}>What this hook does</span>
              <p className="text-sm leading-6 text-foreground/90">{summary}</p>
            </div>
          ) : null}
        </div>

        {/* The example first: the code of a hook can be hundreds of lines. */}
        {example ? (
          <div className="flex shrink-0 flex-col gap-3">
            <ExampleCodeBlock
              title="Example input"
              badge={<span className="font-mono text-[10px] text-muted-foreground">event</span>}
              code={example.exampleInput}
            />
            <ExampleCodeBlock
              title="Example decision"
              badge={<DecisionBadge label={example.decisionLabel} tone={example.decisionTone} />}
              code={example.exampleDecision}
            />
          </div>
        ) : null}

        {hook.source === undefined ? (
          <AlertCallout tone="error">{error ?? "The extension has no such file."}</AlertCallout>
        ) : (
          <CodeViewer
            source={hook.source}
            language="typescript"
            title={hook.file}
            label="typescript"
            stickyTop="top-0"
            className={cn("w-full min-w-0 shrink-0", !touch && "max-h-[50dvh]")}
          />
        )}
      </div>
    </div>
  );
}

/** Preview dialog (bottom sheet on phones) for one extension hook. */
export function HookPreview({
  hook,
  pkg,
  error,
  onClose,
}: {
  hook: PackageHook | null;
  pkg: MarketplacePackage;
  /** Why the code is not here. */
  error?: string;
  onClose: () => void;
}) {
  return (
    <ResponsiveOverlay
      desktop="dialog"
      open={hook !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <ResponsiveOverlayContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        {hook ? <HookPreviewBody hook={hook} pkg={pkg} error={error} /> : null}
      </ResponsiveOverlayContent>
    </ResponsiveOverlay>
  );
}
