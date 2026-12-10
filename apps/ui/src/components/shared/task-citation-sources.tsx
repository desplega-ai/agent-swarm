import { CircleCheck } from "lucide-react";
import { Fragment, useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTapToggle } from "@/lib/json-render/tip";
import {
  citationHttpUrl,
  citationVerifies,
  type TaskCitation,
  taskCitationSourceCitations,
} from "../../../../../src/utils/task-citations";

/**
 * The "Sources:" lines under a task's output. A verification shows a green
 * check whose tooltip (hover, focus or tap) names the check and links to it.
 */
export function TaskCitationSources({
  text,
  citations,
}: {
  /** The unrendered output: its `[citation:N]` markers decide what counts as cited. */
  text: string;
  citations: readonly TaskCitation[];
}) {
  const groups = taskCitationSourceCitations(text, citations);
  if (groups.length === 0) return null;
  return (
    <div data-slot="citation-sources" className="mt-2 space-y-0.5 text-xs text-muted-foreground">
      {groups.map((group) => (
        <p key={group.heading} className="break-words">
          {group.heading}:{" "}
          {group.citations.map((citation, i) => (
            <Fragment key={citation.index}>
              {i > 0 && " · "}
              <Source citation={citation} />
            </Fragment>
          ))}
        </p>
      ))}
    </div>
  );
}

function Source({ citation }: { citation: TaskCitation }) {
  const href = citation.resolvedUrl ? citationHttpUrl(citation.resolvedUrl) : null;
  const verifies = citationVerifies(citation);
  const marker = `[${citation.index}]`;
  return (
    <span>
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary underline-offset-4 hover:underline"
        >
          {marker}
        </a>
      ) : (
        marker
      )}{" "}
      {citation.label || citation.kind}
      {verifies && <VerifiedCheck claim={verifies} href={href} />}
    </span>
  );
}

function VerifiedCheck({ claim, href }: { claim: string; href: string | null }) {
  const [open, setOpen] = useState(false);
  const tap = useTapToggle(open, setOpen, () => true);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        type="button"
        aria-label={`Verified: ${claim}`}
        className="ml-1 inline-flex align-text-bottom rounded-full text-status-success-solid focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring hit-area [--hit-size:44px]"
        {...tap}
      >
        <CircleCheck className="size-3.5" aria-hidden />
      </TooltipTrigger>
      <TooltipContent className="max-w-xs text-left">
        <p className="font-medium">Verified</p>
        <p className="break-words">{claim}</p>
        {href && (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-2"
          >
            Open check ↗
          </a>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
