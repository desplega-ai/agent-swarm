import { CircleCheck } from "lucide-react";
import { Fragment, type ReactNode, useRef, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTapToggle } from "@/lib/json-render/tip";
import { cn } from "@/lib/utils";
import {
  CITED_SOURCE_HREF,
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
 * A green check for verified claims, for the reply's action row (beside Copy).
 * Citations proving the same claim merge; when a task has 2+ claims they share
 * one check whose tooltip and popover list every claim. Only renderable
 * citations count, so a dropped one adds no check. Null when unverified.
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
      <VerifiedCheck checks={checks} />
    </span>
  );
}

interface SourceData {
  index: number;
  label: string;
  href: string | null;
}

interface VerifiedCheckData {
  /** The first proving citation's index. */
  index: number;
  claim: string;
  sources: SourceData[];
}

const sourceData = (citation: TaskCitation): SourceData => ({
  index: citation.index,
  label: citation.label || citation.kind,
  href: citation.resolvedUrl ? citationHttpUrl(citation.resolvedUrl) : null,
});

function checkData(verification: TaskVerification): VerifiedCheckData {
  return {
    index: verification.citations[0]?.index ?? 0,
    claim: verification.claim,
    sources: verification.citations.map(sourceData),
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
  return (tree: HastNode) => renameLinks(tree, VERIFIED_CHECK_HREF, "verified-check");
}

/** The same for the sources of the format `drawn`: `citedSourceComponents` draws a `cited-source`. */
export function rehypeCitedSources() {
  return (tree: HastNode) => renameLinks(tree, CITED_SOURCE_HREF, "cited-source");
}

function renameLinks(node: HastNode, pattern: RegExp, tagName: string) {
  for (const child of node.children ?? []) {
    const href = child.tagName === "a" ? child.properties?.href : undefined;
    if (typeof href === "string" && pattern.test(href)) child.tagName = tagName;
    else renameLinks(child, pattern, tagName);
  }
}

/** Streamdown `components` for `rehypeVerifiedChecks`: the inline check of the claim the link names. */
export function verifiedCheckComponents(citations: readonly TaskCitation[]) {
  return {
    "verified-check": ({ href }: { href?: string }) => {
      const index = Number(href?.match(VERIFIED_CHECK_HREF)?.[1]);
      const verification = taskVerifications(citations).find((entry) =>
        entry.citations.some((citation) => citation.index === index),
      );
      return verification ? <VerifiedCheck checks={[checkData(verification)]} inline /> : null;
    },
  };
}

/** Streamdown `components` for `rehypeCitedSources`: a small `[N]` that names its source. */
export function citedSourceComponents(citations: readonly TaskCitation[]) {
  return {
    "cited-source": ({ href }: { href?: string }) => {
      const index = Number(href?.match(CITED_SOURCE_HREF)?.[1]);
      const citation = citations.find((entry) => entry.index === index);
      if (!citation) return null;
      const source = sourceData(citation);
      return (
        <CitationMark
          href={source.href}
          label={`Source [${index}]: ${source.label}`}
          className={SOURCE_CLASS}
          details={<SourceLabel source={source} />}
        >
          [{index}]
        </CitationMark>
      );
    },
  };
}

const SOURCE_CLASS =
  "rounded-sm text-meta text-muted-foreground no-underline outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring hit-area [--hit-size:44px]";
// The row's icon-xs ghost button, in green. Plain elements, not `Button`, so the
// root test run's stubs of ui primitives cannot drop the link.
const CHECK_CLASS =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-status-success-solid outline-none transition-colors hover:bg-accent dark:hover:bg-accent/50 focus-visible:ring-1 focus-visible:ring-ring hit-area [--hit-size:44px]";
// The same check sized to sit in a line of prose, where a cited source's [N] would be.
const INLINE_CHECK_CLASS =
  "ml-0.5 inline-flex size-4 items-center justify-center rounded-sm align-[-0.15em] text-status-success-solid no-underline outline-none transition-colors hover:bg-accent dark:hover:bg-accent/50 focus-visible:ring-1 focus-visible:ring-ring hit-area [--hit-size:44px]";

function VerifiedCheck({
  checks,
  inline = false,
}: {
  checks: readonly VerifiedCheckData[];
  inline?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const closedByPointerRef = useRef(false);
  const first = checks[0];
  if (!first) return null;
  const multi = checks.length > 1;
  const label = multi ? `Verified: ${checks.length} claims` : `Verified: ${first.claim}`;
  const className = inline ? INLINE_CHECK_CLASS : CHECK_CLASS;
  const icon = <CircleCheck className={inline ? "size-3" : "size-3.5"} aria-hidden />;
  const details = <ChecksDetails checks={checks} />;
  // The tooltip is portaled and closes on blur, so Tab never reaches its source links.
  // One claim with one linked source: the check is itself that link, Enter follows it, and a
  // touch tap toggles the tooltip (useTapToggle) instead of navigating away immediately.
  // Multiple claims or multiple sources (mixed linkless + URL included): the check is a button
  // whose Enter, click, or touch tap opens the scrollable list in a popover that takes focus and
  // fits the viewport.
  if (multi || first.sources.length > 1) {
    return (
      <Popover
        open={listOpen}
        onOpenChange={(next) => {
          setListOpen(next);
          if (next) {
            setOpen(false);
            closedByPointerRef.current = false;
          }
        }}
      >
        <Tooltip open={open && !listOpen} onOpenChange={setOpen}>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <button type="button" aria-label={label} className={className}>
                {icon}
              </button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent collisionPadding={8} className="max-w-xs text-left">
            <div className="max-h-[min(20rem,var(--radix-tooltip-content-available-height))] overflow-y-auto">
              {details}
            </div>
          </TooltipContent>
        </Tooltip>
        <PopoverContent
          align="start"
          collisionPadding={8}
          aria-label={label}
          className="max-h-[min(20rem,var(--radix-popover-content-available-height))] w-auto max-w-[min(20rem,var(--radix-popover-content-available-width))] overflow-y-auto overscroll-contain p-3 text-xs"
          onPointerDownOutside={() => {
            closedByPointerRef.current = true;
          }}
          onCloseAutoFocus={(event) => {
            if (closedByPointerRef.current) {
              event.preventDefault();
              closedByPointerRef.current = false;
            }
          }}
        >
          {details}
        </PopoverContent>
      </Popover>
    );
  }
  return (
    <CitationMark
      href={first.sources[0]?.href ?? null}
      label={label}
      className={className}
      details={details}
    >
      {icon}
    </CitationMark>
  );
}

/** A mark that is the link to its one source, or a button without a link. Its tooltip has `details`. */
function CitationMark({
  href,
  label,
  className,
  details,
  children,
}: {
  href: string | null;
  label: string;
  className: string;
  details: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const tap = useTapToggle(open, setOpen, () => true);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild {...tap}>
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={label}
            className={className}
          >
            {children}
          </a>
        ) : (
          <button type="button" aria-label={label} className={className}>
            {children}
          </button>
        )}
      </TooltipTrigger>
      <TooltipContent className="max-w-xs text-left">{details}</TooltipContent>
    </Tooltip>
  );
}

/** One claim, or a separated list of claims, shared by the tooltip and popover. */
function ChecksDetails({ checks }: { checks: readonly VerifiedCheckData[] }) {
  if (checks.length === 1) return <CheckDetails check={checks[0]} />;
  return (
    <div className="space-y-2">
      <p className="font-medium">Verified ({checks.length})</p>
      {checks.map((check, i) => (
        <div key={check.claim} className={i > 0 ? "border-t border-current/15 pt-2" : undefined}>
          <CheckDetails check={check} showHeading={false} />
        </div>
      ))}
    </div>
  );
}

/** The claim and its sources, shared by the check's tooltip and its sources popover. */
function CheckDetails({
  check,
  showHeading = true,
}: {
  check: VerifiedCheckData;
  showHeading?: boolean;
}) {
  return (
    <>
      {showHeading && <p className="font-medium">Verified</p>}
      <p className="break-words">{check.claim}</p>
      {check.sources.map((source) => (
        <SourceLabel key={source.index} source={source} className="mt-1 opacity-80" />
      ))}
    </>
  );
}

function SourceLabel({ source, className }: { source: SourceData; className?: string }) {
  if (!source.href) return <p className={cn("break-words", className)}>{source.label}</p>;
  return (
    <a
      href={source.href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "block break-words rounded-sm underline underline-offset-2 outline-none focus-visible:ring-1 focus-visible:ring-ring",
        className,
      )}
    >
      {/* As text: iOS draws the bare arrow as an emoji. */}
      {`${source.label} ↗\uFE0E`}
    </a>
  );
}
