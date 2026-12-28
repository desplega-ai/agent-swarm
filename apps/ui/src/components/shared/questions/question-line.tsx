import { forwardRef, type ReactNode } from "react";
import { Streamdown } from "streamdown";
import type { ApprovalQuestion } from "@/api/types";
import {
  MARKDOWN_IMAGE_COMPONENTS,
  MARKDOWN_IMAGE_REHYPE_PLUGINS,
} from "@/components/shared/markdown-image";
import { StatusIcon, type StatusTone } from "@/components/shared/status-icon";
import { cn, normalizeNewlines } from "@/lib/utils";
import { WRAP } from "./answer-view";

/**
 * One of several questions in the card of a host: a line with its name and its answer. One question
 * is open and shows all of itself, in the place of its line. Nothing slides: a person goes through
 * many of these.
 */
export const QuestionLine = forwardRef<
  HTMLLIElement,
  {
    index: number;
    name: string;
    /** In words. Null: no answer yet. */
    answer: string | null;
    statusTone: StatusTone;
    statusLabel?: string;
    open: boolean;
    onOpen: () => void;
    children: ReactNode;
  }
>(function QuestionLine(
  { index, name, answer, statusTone, statusLabel, open, onOpen, children },
  ref,
) {
  return (
    <li
      ref={ref}
      tabIndex={-1}
      data-question-index={index}
      // No line between the lines: the open one has a color, and the others stand close.
      className={cn(
        "scroll-mt-4 scroll-mb-28 outline-none",
        open && "my-1.5 bg-muted/50 first:mt-0",
      )}
    >
      {open ? (
        <div className="flex gap-3 px-4 pt-3 pb-4 max-md:gap-2.5">
          <StatusIcon tone={statusTone} label={statusLabel} className="mt-1" />
          <div
            className={cn(
              "flex min-w-0 flex-1 flex-col gap-3",
              // A pick closes the question, so a short option needs no circle.
              "[&_[role=radio].rounded-full>span:first-child]:hidden",
            )}
          >
            {children}
          </div>
        </div>
      ) : (
        <button
          type="button"
          aria-expanded={false}
          // The arrows go from line to line: Tab goes on to what is under the list.
          tabIndex={-1}
          onClick={onOpen}
          className="flex min-h-9 w-full items-center gap-3 px-4 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset max-md:min-h-11 max-md:gap-2.5"
        >
          <StatusIcon tone={statusTone} label={statusLabel} focusable={false} />
          <span className={cn("min-w-0 flex-1 truncate", answer && "text-muted-foreground")}>
            {name}
          </span>
          {answer ? (
            <span className="max-w-2/5 shrink-0 truncate font-medium">{answer}</span>
          ) : null}
        </button>
      )}
    </li>
  );
});

/** A question in full: its name, and what it says about itself. */
export function QuestionText({ question }: { question: ApprovalQuestion }) {
  return (
    <div className={cn("flex flex-col gap-1.5 text-sm", WRAP)}>
      <div className="font-semibold leading-snug [&_p]:my-0">
        <Streamdown>{normalizeNewlines(question.label)}</Streamdown>
      </div>
      {question.description ? (
        <div className="prose-chat max-w-prose text-muted-foreground">
          <Streamdown
            components={MARKDOWN_IMAGE_COMPONENTS}
            rehypePlugins={MARKDOWN_IMAGE_REHYPE_PLUGINS}
          >
            {normalizeNewlines(question.description)}
          </Streamdown>
        </div>
      ) : null}
    </div>
  );
}
