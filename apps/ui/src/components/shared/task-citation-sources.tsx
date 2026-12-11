import { CircleCheck } from "lucide-react";
import { Fragment, useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTapToggle } from "@/lib/json-render/tip";
import { cn } from "@/lib/utils";
import {
  citationHttpUrl,
  citationVerifies,
  type TaskCitation,
  type TaskVerification,
  taskCitationSourceCitations,
  taskVerifications,
  VERIFIED_CHECK_HREF,
} from "../../../../../src/utils/task-citations";

/**
 * The "Sources:" lines under a task's output. A verification's check is not
 * drawn here: `TaskVerifiedChecks` puts it in the reply's action row.
 */
export function TaskCitationSources({
  text,
  citations,
  inlineVerified = false,
}: {
  /** The unrendered output: its `[citation:N]` markers decide what counts as cited. */
  text: string;
  citations: readonly TaskCitation[];
  /** The text draws verifications as inline checks (`InlineVerifiedCheck`), so they are left out here. */
  inlineVerified?: boolean;
}) {
  const groups = taskCitationSourceCitations(text, citations)
    .map((group) => ({
      ...group,
      citations: inlineVerified
        ? group.citations.filter((citation) => !citationVerifies(citation))
        : group.citations,
    }))
    .filter((group) => group.citations.length > 0);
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
 * A green check per verified claim, for the reply's action row (beside Copy).
 * Citations proving the same claim share one check. Only renderable citations
 * count, so a dropped one adds no check. Null when there is no verification.
 */
export function TaskVerifiedChecks({
  citations,
  className,
}: {
  citations: readonly TaskCitation[];
  className?: string;
}) {
  const checks = verifiedChecks(citations);
  if (checks.length === 0) return null;
  return (
    <span
      data-slot="verified-checks"
      className={cn("-my-1 inline-flex shrink-0 items-center", className)}
    >
      {checks.map((check) => (
        <VerifiedCheck key={check.index} check={check} />
      ))}
    </span>
  );
}

interface VerifiedCheckData {
  /** The first proving citation's index. */
  index: number;
  claim: string;
  sources: { index: number; label: string; href: string | null }[];
}

function checkData(verification: TaskVerification): VerifiedCheckData {
  return {
    index: verification.citations[0]?.index ?? 0,
    claim: verification.claim,
    sources: verification.citations.map((citation) => ({
      index: citation.index,
      label: citation.label || citation.kind,
      href: citation.resolvedUrl ? citationHttpUrl(citation.resolvedUrl) : null,
    })),
  };
}

/** The checks `TaskVerifiedChecks` draws, one per claim, in citation order. */
export function verifiedChecks(citations: readonly TaskCitation[]): VerifiedCheckData[] {
  return taskVerifications(citations).map(checkData);
}

interface HastNode {
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/**
 * Rehype plugin: renames each `[✓](#verified-N)` link that
 * `renderTaskCitations(..., inlineVerified)` writes to `verified-check`, which
 * `verifiedCheckComponents` draws. Add it after Streamdown's own plugins.
 */
export function rehypeVerifiedChecks() {
  return (tree: HastNode) => {
    const walk = (node: HastNode) => {
      for (const child of node.children ?? []) {
        const href = child.tagName === "a" ? child.properties?.href : undefined;
        if (typeof href === "string" && VERIFIED_CHECK_HREF.test(href))
          child.tagName = "verified-check";
        else walk(child);
      }
    };
    walk(tree);
  };
}

/** Streamdown `components` for `rehypeVerifiedChecks`: the inline check of the claim the link names. */
export function verifiedCheckComponents(citations: readonly TaskCitation[]) {
  return {
    "verified-check": ({ href }: { href?: string }) => {
      const index = Number(href?.match(VERIFIED_CHECK_HREF)?.[1]);
      const verification = taskVerifications(citations).find((entry) =>
        entry.citations.some((citation) => citation.index === index),
      );
      return verification ? <VerifiedCheck check={checkData(verification)} inline /> : null;
    },
  };
}

// The row's icon-xs ghost button, in green. Plain elements, not `Button`, so the
// root test run's stubs of ui primitives cannot drop the link.
const CHECK_CLASS =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-status-success-solid outline-none transition-colors hover:bg-accent dark:hover:bg-accent/50 focus-visible:ring-1 focus-visible:ring-ring hit-area [--hit-size:44px]";
// The same check sized to sit in a line of prose, where a cited source's [N] would be.
const INLINE_CHECK_CLASS =
  "ml-0.5 inline-flex size-4 items-center justify-center rounded-sm align-[-0.15em] text-status-success-solid no-underline outline-none transition-colors hover:bg-accent dark:hover:bg-accent/50 focus-visible:ring-1 focus-visible:ring-ring hit-area [--hit-size:44px]";

function VerifiedCheck({ check, inline = false }: { check: VerifiedCheckData; inline?: boolean }) {
  const [open, setOpen] = useState(false);
  const tap = useTapToggle(open, setOpen, () => true);
  const label = `Verified: ${check.claim}`;
  const href = check.sources.find((source) => source.href)?.href ?? null;
  const className = inline ? INLINE_CHECK_CLASS : CHECK_CLASS;
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      {/* With evidence the check is itself the link (the first source's). The tooltip is
          portaled and closes on blur, so Tab never reaches its source links; Enter on the
          check follows the evidence instead. A tap only toggles the tooltip (useTapToggle). */}
      <TooltipTrigger asChild {...tap}>
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={label}
            className={className}
          >
            <CircleCheck className={inline ? "size-3" : "size-3.5"} aria-hidden />
          </a>
        ) : (
          <button type="button" aria-label={label} className={className}>
            <CircleCheck className={inline ? "size-3" : "size-3.5"} aria-hidden />
          </button>
        )}
      </TooltipTrigger>
      <TooltipContent className="max-w-xs text-left">
        <p className="font-medium">Verified</p>
        <p className="break-words">{check.claim}</p>
        {check.sources.map((source) =>
          source.href ? (
            <a
              key={source.index}
              href={source.href}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-1 block break-words opacity-80 underline underline-offset-2"
            >
              {source.label} ↗
            </a>
          ) : (
            <p key={source.index} className="mt-1 break-words opacity-80">
              {source.label}
            </p>
          ),
        )}
      </TooltipContent>
    </Tooltip>
  );
}
