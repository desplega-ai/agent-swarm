/**
 * Sessions surface — a task's final outcome: inline prose for a completed
 * turn, a tinted frame for failed / cancelled / skipped ones. Lives in its own module
 * so `task-card.tsx` and `review-ack.tsx` can share
 * it without importing each other.
 */

import { Check, Copy } from "lucide-react";
import { memo, type ReactNode, useMemo } from "react";
import { Streamdown } from "streamdown";
import { renderTaskCitations } from "../../../../../src/utils/task-citations";
import "streamdown/styles.css";
import type { AgentTask } from "@/api/types";
import { InlineIdentifierCode } from "@/components/shared/inline-identifier-code";
import { JsonTree } from "@/components/shared/json-tree";
import { MarkdownImage } from "@/components/shared/markdown-image";
import { SwarmLinkChip, useSwarmLinkPlugins } from "@/components/shared/markdown-link-chip";
import { ShowMore } from "@/components/shared/show-more";
import {
  rehypeVerifiedChecks,
  TaskCitationSources,
  TaskVerifiedChecks,
  verifiedCheckComponents,
} from "@/components/shared/task-citation-sources";
import { TaskUiSpecView } from "@/components/shared/task-ui-spec-view";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { useSlackPerson, useSlackReplyFormat } from "@/hooks/use-slack-reply-format";
import { parseJsonOutput } from "@/lib/json-output";
import { linkSlackPeople } from "@/lib/slack-text";
import { type TaskReason, taskReason } from "@/lib/task-reason";
import { cn, normalizeNewlines } from "@/lib/utils";

/**
 * The text a completed task's Copy writes: the output with citations rendered
 * and Slack tokens readable (`format`), or the raw JSON. Null when there is
 * nothing to copy.
 */
export function outcomeCopyText(
  task: AgentTask,
  format: (markdown: string) => string,
): string | null {
  if (task.status !== "completed" || !task.output?.trim()) return null;
  if (parseJsonOutput(task.output)) return task.output.trim();
  return renderTaskCitations(format(task.output), task.citations ?? [], "markdown").trim();
}

export const TaskOutcome = memo(function TaskOutcome({
  task,
  fallbackLines,
  hideCopy = false,
  clamp = false,
}: {
  task: AgentTask;
  fallbackLines?: string[];
  /**
   * Leave out the hover Copy and the verified checks of a completed output: the
   * caller puts them in its own action row.
   */
  hideCopy?: boolean;
  /** Clamp a long output behind "Show more" (a worker's outcome inside a turn). */
  clamp?: boolean;
}) {
  fallbackLines = fallbackLines ?? [];
  const format = useSlackReplyFormat();
  const personOf = useSlackPerson();
  // The shown text has person chips. Copied text keeps plain names.
  const formatShown = (markdown: string) => format(linkSlackPeople(markdown, personOf));
  const reason = taskReason(task);
  if (reason) {
    return (
      <OutcomeFrame
        label={reason.label}
        text={formatShown(reason.text)}
        copyText={format(reason.text).trim()}
        tone={reason.tone}
      />
    );
  }
  if (task.status === "completed" && task.output && task.output.trim().length > 0) {
    const json = parseJsonOutput(task.output);
    const uiSpec = task.uiSpec ? <TaskUiSpecView task={task} /> : null;
    if (json) {
      return (
        <>
          <OutcomeJson data={json} raw={task.output.trim()} hideCopy={hideCopy} />
          {uiSpec}
        </>
      );
    }
    return (
      <>
        <OutcomeProse
          text={renderTaskCitations(
            formatShown(task.output),
            task.citations ?? [],
            "markdown",
            false,
            true,
          )}
          citations={task.citations}
          copyText={outcomeCopyText(task, format) ?? ""}
          sources={
            <TaskCitationSources
              text={task.output}
              citations={task.citations ?? []}
              inlineVerified
            />
          }
          verified={
            hideCopy ? null : (
              <TaskVerifiedChecks citations={task.citations ?? []} className="mt-1.5 -ml-1" />
            )
          }
          hideCopy={hideCopy}
          clamp={clamp}
        />
        {uiSpec}
      </>
    );
  }
  // The chain-of-thought above already covers active states — only fall
  // through to the cached summaryLines as a final fallback when nothing
  // else has surfaced.
  if (fallbackLines.length === 0) return null;
  return (
    <ul className="text-xs text-muted-foreground space-y-0.5 italic">
      {fallbackLines.map((line, idx) => (
        <li key={idx} className="truncate">
          {line}
        </li>
      ))}
    </ul>
  );
});

// Env-var names in inline code get a copy button; other inline code is unchanged.
// Links to this swarm render as chips (`useSwarmLinkPlugins`), and embedded
// images open in an in-app preview dialog (`MarkdownImage`).
const STREAMDOWN_COMPONENTS = {
  inlineCode: InlineIdentifierCode,
  "swarm-link": SwarmLinkChip,
  img: MarkdownImage,
};

const outcomePluginsCache = new WeakMap<
  ReturnType<typeof useSwarmLinkPlugins>,
  ReturnType<typeof useSwarmLinkPlugins>
>();

/**
 * Successful output — renders inline as plain prose, no border. Hover surfaces
 * a single Copy action top-right so the chrome is invisible until needed.
 */
function OutcomeProse({
  text,
  citations,
  copyText,
  sources,
  verified,
  hideCopy,
  clamp,
}: {
  text: string;
  /** Draws the text's `[✓](#verified-N)` markers as checks. */
  citations: AgentTask["citations"];
  copyText: string;
  /** Drawn under the text: the sources lines. */
  sources: ReactNode;
  /** The verified checks, under the clamp so "Show more" never hides them. */
  verified: ReactNode;
  hideCopy: boolean;
  clamp: boolean;
}) {
  const trimmed = text.trim();
  const linkPlugins = useSwarmLinkPlugins();
  const rehypePlugins = useMemo(() => {
    let cached = outcomePluginsCache.get(linkPlugins);
    if (!cached) {
      cached = [...linkPlugins, rehypeVerifiedChecks];
      outcomePluginsCache.set(linkPlugins, cached);
    }
    return cached;
  }, [linkPlugins]);
  const hasVerified = Boolean(citations?.some((citation) => citation.verifies));
  const components = useMemo(
    () =>
      hasVerified
        ? { ...STREAMDOWN_COMPONENTS, ...verifiedCheckComponents(citations ?? []) }
        : STREAMDOWN_COMPONENTS,
    [hasVerified, citations],
  );
  // The Sessions Cite action accepts selections inside one outcome body.
  const prose = (
    <div
      data-outcome-text=""
      className="text-sm leading-relaxed text-foreground/85 min-w-0 break-words [&_pre]:overflow-x-auto [&_pre]:max-w-full prose-chat"
    >
      <Streamdown mode="static" components={components} rehypePlugins={rehypePlugins}>
        {normalizeNewlines(trimmed)}
      </Streamdown>
      {sources}
    </div>
  );
  // The clamp wraps only the text: the absolutely positioned Copy button is
  // taller than one line, and inside `ShowMore` it would count as overflow.
  return (
    <OutcomeCopyShell copyText={copyText} hideCopy={hideCopy}>
      {clamp ? <ShowMore>{prose}</ShowMore> : prose}
      {verified}
    </OutcomeCopyShell>
  );
}

/**
 * JSON output (a structured-output completion, or a lone ```json block) —
 * a collapsible tree with per-key copy. The top-right Copy still copies the
 * raw output text unchanged.
 */
function OutcomeJson({ data, raw, hideCopy }: { data: unknown; raw: string; hideCopy: boolean }) {
  return (
    <OutcomeCopyShell copyText={raw} hideCopy={hideCopy}>
      <div data-outcome-text="">
        <JsonTree data={data} defaultExpandDepth={2} maxHeight="60vh" copyable className="pr-8" />
      </div>
    </OutcomeCopyShell>
  );
}

function OutcomeCopyShell({
  copyText,
  hideCopy,
  children,
}: {
  copyText: string;
  hideCopy: boolean;
  children: ReactNode;
}) {
  const { copied, copy } = useCopyToClipboard();
  if (hideCopy) return <div className="relative min-w-0">{children}</div>;
  return (
    <div className="relative min-w-0 group/outcome">
      {children}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon"
            variant="ghost"
            onClick={() => copy(copyText)}
            // Touch screens: a 44 px button around the same icon spot (the `hit-area`
            // utility would undo `absolute`).
            className="absolute top-0 right-0 h-6 w-6 opacity-70 md:opacity-0 md:group-hover/outcome:opacity-70 hover:opacity-100 transition-opacity pointer-coarse:-top-2.5 pointer-coarse:-right-2.5 pointer-coarse:size-11"
            aria-label={copied ? "Copied" : "Copy output to clipboard"}
          >
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{copied ? "Copied" : "Copy output"}</TooltipContent>
      </Tooltip>
    </div>
  );
}

/**
 * Tinted block — only used for failed/cancelled. Worth the chrome because the
 * negative state genuinely needs attention.
 */
// A skip is a decision, not an error: a muted frame and label, plain body text.
const FRAME_TONE: Record<TaskReason["tone"], { frame: string; label: string; body: string }> = {
  error: {
    frame: "border-status-error/30 bg-status-error/5",
    label: "text-status-error-strong",
    body: "text-status-error-strong",
  },
  neutral: {
    frame: "border-border bg-muted/30",
    label: "text-muted-foreground",
    body: "text-foreground/90",
  },
};

function OutcomeFrame({
  label,
  text,
  copyText,
  tone,
}: {
  label: string;
  text: string;
  copyText: string;
  tone: TaskReason["tone"];
}) {
  const rehypePlugins = useSwarmLinkPlugins();
  const { copied, copy } = useCopyToClipboard();
  return (
    <div
      className={cn(
        "rounded-md border px-3 py-2 mt-0.5 min-w-0 relative group/outcome",
        FRAME_TONE[tone].frame,
      )}
    >
      <div className="flex items-center justify-between gap-2 mb-1">
        <p className={cn("text-[10px] uppercase tracking-wider font-mono", FRAME_TONE[tone].label)}>
          {label}
        </p>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="icon"
              variant="ghost"
              onClick={() => copy(copyText)}
              className="h-6 w-6 -mr-1 opacity-60 hover:opacity-100"
              aria-label={copied ? "Copied" : "Copy to clipboard"}
            >
              {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{copied ? "Copied" : "Copy"}</TooltipContent>
        </Tooltip>
      </div>
      <div
        data-outcome-text=""
        className={cn(
          "text-xs min-w-0 break-words [&_pre]:overflow-x-auto [&_pre]:max-w-full",
          FRAME_TONE[tone].body,
        )}
      >
        <Streamdown mode="static" components={STREAMDOWN_COMPONENTS} rehypePlugins={rehypePlugins}>
          {normalizeNewlines(text.trim())}
        </Streamdown>
      </div>
    </div>
  );
}
