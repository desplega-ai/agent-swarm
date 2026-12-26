/** Discard: ends a question without an answer. It always asks first, because it stops work of the team. */

import { useRef, useState } from "react";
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
import type { Act } from "./use-inbox-actions";
import { useInboxKeys } from "./use-inbox-keys";

export function DiscardButton({
  item,
  approval: { id, workflowRunId },
  act,
}: {
  item: InboxItem;
  approval: NonNullable<InboxItem["approval"]>;
  act: Act;
}) {
  const cancel = useCancelApprovalRequest();
  const [open, setOpen] = useState(false);
  const yes = useRef<HTMLButtonElement | null>(null);
  const confirmed = useRef(false);
  useInboxKeys({ Backspace: () => setOpen(true) });

  const discard = () =>
    act([item], "Discarded", async () => {
      await cancel.mutateAsync({ id, reason: DISCARD_REASON }).catch(() => {
        throw new Error("Not discarded. Try again.");
      });
    });
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          aria-keyshortcuts="Backspace"
          // At the left, its text starts where the question starts.
          className="max-md:flex-none! md:first:-ml-3"
        >
          Discard <KeyHint>Backspace</KeyHint>
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          yes.current?.focus();
        }}
        // The item leaves after the dialog closed: only then the next item can take the focus.
        onCloseAutoFocus={(event) => {
          if (!confirmed.current) return;
          event.preventDefault();
          discard();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Discard this question?</AlertDialogTitle>
          <AlertDialogDescription>
            {workflowRunId
              ? "Nobody can answer it after this, and its workflow run stops."
              : "Nobody can answer it after this. The agent gets no answer."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className="max-md:h-11">Keep</AlertDialogCancel>
          <AlertDialogAction
            ref={yes}
            variant="destructive"
            className="max-md:h-11"
            onClick={() => {
              confirmed.current = true;
            }}
            onKeyDown={(event) => {
              // Backspace twice discards. A held key only opens the question.
              if (event.key === "Backspace" && !event.repeat) event.currentTarget.click();
            }}
          >
            Discard
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
