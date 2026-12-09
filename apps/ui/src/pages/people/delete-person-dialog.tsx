import { AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { useDeleteUser } from "@/api/hooks/use-users";
import type { User, UserMergeJob } from "@/api/types";
import { AlertCallout } from "@/components/ui/alert-callout";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

const DELETE_ERROR_TEXT: Record<string, string> = {
  last_admin: "This is the last active admin. Make someone else an admin first.",
  self_delete: "You cannot delete your own account.",
  merge_in_progress: "A merge job is already running for this person. Wait for it to finish.",
  delete_in_progress: "This person is already being deleted in the background.",
};

function deleteErrorText(error: Error): string {
  return DELETE_ERROR_TEXT[error.message] ?? error.message;
}

export function DeletePersonDialog({
  user,
  open,
  onOpenChange,
  onDeleted,
}: {
  user: Pick<User, "id" | "name" | "email"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted?: (job: UserMergeJob) => void;
}) {
  const remove = useDeleteUser();

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (remove.isPending) return;
        if (!next) remove.reset();
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {user?.name ?? "person"}?</AlertDialogTitle>
          <AlertDialogDescription>
            This revokes every MCP token and unused invite or connector code for{" "}
            <span className="font-medium text-foreground">{user?.name ?? "this person"}</span>
            {user?.email ? (
              <>
                {" "}
                (<span className="font-mono">{user.email}</span>)
              </>
            ) : null}
            , unlinks their external identities, and removes them from People immediately.
            Historical task and workflow references are cleared in the background.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {remove.error ? (
          <AlertCallout tone="error" icon={AlertCircle}>
            {deleteErrorText(remove.error)}
          </AlertCallout>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.isPending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={remove.isPending || !user}
            onClick={(event) => {
              event.preventDefault();
              if (!user) return;
              remove.mutate(user.id, {
                onSuccess: (job) => {
                  toast.success(`Deletion queued for ${user.name}`, {
                    description: `Removed from People. Cleanup job ${job.id.slice(0, 8)} is running in the background.`,
                  });
                  onOpenChange(false);
                  onDeleted?.(job);
                },
              });
            }}
          >
            {remove.isPending ? "Deleting…" : "Delete person"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
