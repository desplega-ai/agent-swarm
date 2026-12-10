import { CircleCheck } from "lucide-react";
import { Fragment, useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTapToggle } from "@/lib/json-render/tip";
import { cn } from "@/lib/utils";
import {
  citationHttpUrl,
  citationVerifies,
  type TaskCitation,
  taskCitationSourceCitations,
} from "../../../../../src/utils/task-citations";

/**
 * The "Sources:" lines under a task's output. A verification's check is not
 * drawn here: `TaskVerifiedChecks` puts it in the reply's action row.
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
    </span>
  );
}

/**
 * A green check per verification, for the reply's action row (beside Copy).
 * Only the citations the sources line would show count, so a dropped one adds
 * no check. Null when there is no verification.
 */
export function TaskVerifiedChecks({
  text,
  citations,
  className,
}: {
  /** The unrendered output, as for `TaskCitationSources`. */
  text: string;
  citations: readonly TaskCitation[];
  className?: string;
}) {
  const checks = verifiedChecks(text, citations);
  if (checks.length === 0) return null;
  return (
    <span
      data-slot="verified-checks"
      className={cn("-my-1 inline-flex shrink-0 items-center", className)}
    >
      {checks.map((check) => (
        <VerifiedCheck key={check.index} claim={check.claim} href={check.href} />
      ))}
    </span>
  );
}

/** The verifications `TaskVerifiedChecks` draws, in citation order. */
export function verifiedChecks(text: string, citations: readonly TaskCitation[]) {
  return taskCitationSourceCitations(text, citations).flatMap((group) =>
    group.citations.flatMap((citation) => {
      const claim = citationVerifies(citation);
      if (!claim) return [];
      const href = citation.resolvedUrl ? citationHttpUrl(citation.resolvedUrl) : null;
      return [{ index: citation.index, claim, href }];
    }),
  );
}

// The row's icon-xs ghost button, in green. Plain elements, not `Button`, so the
// root test run's stubs of ui primitives cannot drop the link.
const CHECK_CLASS =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-status-success-solid outline-none transition-colors hover:bg-accent dark:hover:bg-accent/50 focus-visible:ring-1 focus-visible:ring-ring hit-area [--hit-size:44px]";

function VerifiedCheck({ claim, href }: { claim: string; href: string | null }) {
  const [open, setOpen] = useState(false);
  const tap = useTapToggle(open, setOpen, () => true);
  const label = `Verified: ${claim}`;
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      {/* With evidence the check is itself the link. The tooltip is portaled and closes
          on blur, so Tab never reaches its "Open check"; Enter on the check follows the
          evidence instead. A tap only toggles the tooltip (useTapToggle). */}
      <TooltipTrigger asChild {...tap}>
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={label}
            className={CHECK_CLASS}
          >
            <CircleCheck className="size-3.5" aria-hidden />
          </a>
        ) : (
          <button type="button" aria-label={label} className={CHECK_CLASS}>
            <CircleCheck className="size-3.5" aria-hidden />
          </button>
        )}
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
