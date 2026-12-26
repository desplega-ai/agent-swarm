/** Discard: ends a question without an answer. It always asks first, because it stops work of the team. */

import { type ComponentProps, type ReactNode, useRef, useState } from "react";
import { useCancelApprovalRequest } from "@/api/hooks/use-approval-requests";
import type { InboxItem } from "@/api/types";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { DISCARD_REASON } from "@/components/shared/questions/submit-bar";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { cardsOf } from "@/lib/inbox-stacks";
import type { Act } from "./use-inbox-actions";
import { useInboxKeys } from "./use-inbox-keys";

export function DiscardButton({
  items,
  act,
  label = "Discard",
}: {
  /** Questions. */
  items: InboxItem[];
  act: Act;
  label?: string;
}) {
  return (
    <DiscardCheck items={items} act={act}>
      <Button
        size="sm"
        variant="ghost"
        disabled={items.length === 0}
        aria-keyshortcuts="Backspace"
        // At the left, its text starts where the question starts.
        className="max-md:flex-none! md:first:-ml-3"
      >
        {label} <KeyHint>Backspace</KeyHint>
      </Button>
    </DiscardCheck>
  );
}

/** Asks first. Without a button, it is open from the start. */
export function DiscardCheck({
  items,
  act,
  onKeep,
  children,
}: {
  items: InboxItem[];
  act: Act;
  /** Without a button, the focus goes somewhere else. */
  onKeep?: () => void;
  children?: ReactNode;
}) {
  const cancel = useCancelApprovalRequest();
  const [open, setOpen] = useState(!children);
  useInboxKeys({ Backspace: items.length > 0 ? () => setOpen(true) : undefined });

  const discard = () =>
    // The line under it can say "7 pull requests", and those are not discarded.
    act(items, items.length > 1 ? "Questions discarded" : "Discarded", async ({ approval }) => {
      await cancel.mutateAsync({ id: approval!.id, reason: DISCARD_REASON }).catch(() => {
        throw new Error("Not discarded. Try again.");
      });
    });
  const runs = new Set(items.flatMap(({ approval }) => approval?.workflowRunId ?? [])).size;
  const [title, them, their, agents] =
    items.length > 1
      ? [`Discard ${items.length} questions?`, "them", "their", "The agents get"]
      : ["Discard this question?", "it", "its", "The agent gets"];
  const stops = runs > 1 ? `${runs} workflow runs stop` : "workflow run stops";
  const end = runs > 0 ? `, and ${their} ${stops}.` : `. ${agents} no answer.`;
  // The dialog can cover the row in the list that it is about.
  const [card, other] = children ? [] : cardsOf(items, []);
  return (
    <Check
      open={open}
      onOpenChange={setOpen}
      trigger={children}
      title={title}
      onYes={discard}
      onKeep={onKeep}
      yes={{
        children: "Discard",
        variant: "destructive",
        onKeyDown: (event) => {
          // Backspace twice discards. A held key only opens the question.
          if (event.key === "Backspace" && !event.repeat) event.currentTarget.click();
        },
      }}
    >
      {card && !other ? (
        <span className="mb-1 block font-medium text-foreground">{card.title}</span>
      ) : null}
      Nobody can answer {them} after this{end}
    </Check>
  );
}

/** The dialog that asks before an act. Enter says yes, and Escape keeps all as it is. */
export function Check({
  open,
  onOpenChange,
  trigger,
  title,
  yes,
  onYes,
  onKeep,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger?: ReactNode;
  title: string;
  /** The button of the act. */
  yes: ComponentProps<typeof AlertDialogAction>;
  onYes: () => void;
  /** Puts the focus somewhere else than on the trigger. */
  onKeep?: () => void;
  children: ReactNode;
}) {
  const button = useRef<HTMLButtonElement | null>(null);
  const confirmed = useRef(false);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {trigger ? <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger> : null}
      <AlertDialogContent
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          // After Undo, the same card can ask again.
          confirmed.current = false;
          button.current?.focus();
        }}
        // The item leaves after the dialog closed: only then the next item can take the focus.
        onCloseAutoFocus={(event) => {
          if (confirmed.current || onKeep) event.preventDefault();
          if (confirmed.current) onYes();
          else onKeep?.();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{children}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className="max-md:h-11">Keep</AlertDialogCancel>
          <AlertDialogAction
            ref={button}
            className="max-md:h-11"
            onClick={() => {
              confirmed.current = true;
            }}
            {...yes}
          />
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
