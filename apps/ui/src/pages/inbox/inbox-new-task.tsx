/** New work for the swarm: the composer of Sessions, in a dialog and on the empty inbox. */

import { ComposerDock } from "@/components/sessions/composer-dock";
import { SUGGESTIONS } from "@/components/sessions/new-session-view";
import { useStartSession } from "@/components/sessions/use-start-session";
import {
  ResponsiveOverlay,
  ResponsiveOverlayContent,
} from "@/components/shared/responsive-overlay";
import { SuggestionChips } from "@/components/shared/suggestion-chips";
import { DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useIsPhone } from "@/hooks/use-mobile";
import { composerDraftStorageKey, composerDrafts } from "@/lib/composer-drafts";
import { focusItemAfter } from "./use-inbox-focus";

/** The dialog and the empty inbox share what a person typed. */
const DRAFT_KEY = "inbox:new";

export function hasNewTaskDraft(): boolean {
  return composerDrafts.get(composerDraftStorageKey(DRAFT_KEY)).trim() !== "";
}

export function NewTask({ autoFocus, onStarted }: { autoFocus?: boolean; onStarted: () => void }) {
  const phone = useIsPhone();
  const { composerProps, setDraft, isPending } = useStartSession({
    onStarted,
    draftKey: DRAFT_KEY,
  });
  return (
    <div className="flex flex-col gap-3">
      <ComposerDock
        {...composerProps}
        placeholder="What should the swarm do?"
        inputLabel="New task"
        sendLabel="Start"
        autoFocus={autoFocus}
        fullWidth
        touch={phone}
        className="bg-transparent p-0"
      />
      <SuggestionChips suggestions={SUGGESTIONS} onPick={setDraft} disabled={isPending} />
    </div>
  );
}

export function NewTaskDialog({
  open,
  onOpenChange,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStarted: () => void;
}) {
  const phone = useIsPhone();
  return (
    <ResponsiveOverlay desktop="dialog" open={open} onOpenChange={onOpenChange}>
      <ResponsiveOverlayContent
        title="New task"
        className="sm:max-w-xl"
        onCloseAutoFocus={focusItemAfter}
      >
        {phone ? null : (
          <DialogHeader>
            <DialogTitle>New task</DialogTitle>
          </DialogHeader>
        )}
        <NewTask autoFocus onStarted={onStarted} />
      </ResponsiveOverlayContent>
    </ResponsiveOverlay>
  );
}
