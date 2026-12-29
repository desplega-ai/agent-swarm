import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import type { SessionDetailResponse } from "@/api/types";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useCurrentUser } from "@/contexts/current-user-context";
import { setDraft } from "@/lib/session-draft";
import { useCan } from "@/lib/use-can";
import { sessionDisplayTitle } from "@/lib/utils";

export function DeleteSessionButton({
  detail,
  onDelete,
}: {
  detail: SessionDetailResponse;
  onDelete: (id: string) => void;
}) {
  const { userId } = useCurrentUser();
  const allowed = useCan("session.delete");
  const [open, setOpen] = useState(false);
  const cache = useQueryClient();
  const id = detail.root.id;
  const deletion = useMutation({
    mutationFn: () => api.deleteSession(id),
    onSuccess: () => {
      setOpen(false);
      onDelete(id);
      setDraft(id, "");
      for (const key of ["session", "session-extras", "session-shares"]) {
        cache.removeQueries({ queryKey: [key, id] });
      }
      for (const key of [
        "sessions",
        "session-tree",
        "favorites",
        "inbox-state",
        "inbox",
        "tasks",
      ]) {
        void cache.invalidateQueries({ queryKey: [key] });
      }
      toast.success("Session deleted");
    },
  });
  if (!allowed || !userId || detail.owner?.id !== userId || detail.access !== "owner") return null;
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (deletion.isPending) return;
        deletion.reset();
        setOpen(next);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button
          aria-label="Delete session"
          title="Delete session"
          variant="ghost"
          size="icon"
          className="size-11 md:size-7 text-muted-foreground hover:text-destructive"
        >
          <Trash2 className="size-4" />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete session permanently?</AlertDialogTitle>
          <AlertDialogDescription className="break-words">
            This deletes “{sessionDisplayTitle(detail.root)}”, including all its tasks, messages and
            logs. Files are kept. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {deletion.error && (
          <p role="alert" className="text-sm text-destructive">
            {deletion.error.message}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deletion.isPending}>Cancel</AlertDialogCancel>
          <Button
            variant="destructive"
            disabled={deletion.isPending}
            onClick={() => deletion.mutate()}
          >
            {deletion.isPending ? "Deleting…" : "Delete permanently"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
