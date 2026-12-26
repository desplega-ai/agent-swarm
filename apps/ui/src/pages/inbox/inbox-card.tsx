import { type ReactNode, useRef } from "react";
import type { InboxStory, InboxThing } from "@/api/types";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import { BorderBeam } from "@/components/shared/border-beam";
import { stepOf } from "@/lib/inbox-names";
import type { Card } from "@/lib/inbox-stacks";
import { cn } from "@/lib/utils";
import { RelatedThings } from "./inbox-source";
import { CenterStage } from "./inbox-stage";
import { Timeline } from "./inbox-timeline";
import { useTakesFocus } from "./use-inbox-focus";

/** The card on its line, in the middle of the stage. */
export function OpenCard({
  card,
  story,
  things = [],
  bar,
  answer,
  children,
}: {
  card: Card;
  story: InboxStory | undefined;
  /** What stands under the answer. */
  things?: InboxThing[];
  /** On a phone, the answer can stand at the bottom of the screen. */
  bar: boolean;
  answer: ReactNode;
  children: ReactNode;
}) {
  const root = useTakesFocus<HTMLElement>();
  /** The question and its answer. What comes under them does not move them. */
  const question = useRef<HTMLDivElement | null>(null);
  /** It does not wait: the card has a plain border, and the light is only for what needs you. */
  const step = stepOf(card);
  return (
    <>
      <CenterStage target={question} label={card.title}>
        <div className="@container/item mx-auto w-full max-w-[47.5rem] px-3 md:px-6">
          <Timeline item={card} story={story} step={step}>
            <article
              ref={root}
              data-inbox-card=""
              tabIndex={-1}
              aria-label={card.title}
              className={cn(
                "relative rounded-xl border bg-card shadow-md outline-none",
                !step && "border-primary/40",
              )}
            >
              {/* The same light as on a question that waits for you. */}
              {step ? null : <BorderBeam />}
              {/* Ties the card to its mark on the line. */}
              <span
                aria-hidden
                className={cn(
                  "absolute top-[31px] -left-4 h-0.5 w-4 max-md:hidden",
                  step ? "bg-foreground/25" : "bg-primary/40",
                )}
              />
              <div
                ref={question}
                className="group/item flex flex-col gap-5 p-5 max-md:gap-4 max-md:p-4"
              >
                {children}
                {bar ? null : answer}
              </div>
              <AnimatedReveal
                open={things.length > 0}
                // The band of the answer is not between them.
                className={cn(bar && "border-t")}
              >
                <RelatedThings things={things} />
              </AnimatedReveal>
            </article>
          </Timeline>
        </div>
      </CenterStage>
      {bar ? answer : null}
    </>
  );
}
