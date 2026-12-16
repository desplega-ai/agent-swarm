import { AlertCircle, Info, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useAgentProfile, useDeleteAgentProfile } from "@/api/hooks/use-agent-profiles";
import type { AgentProfile } from "@/api/types";
import {
  AgentProfilePreview,
  agentProfilesErrorMessage,
} from "@/components/shared/agent-profile-preview";
import { ManagedByBadge } from "@/components/shared/managed-by-badge";
import { ManagedNotice } from "@/components/shared/managed-notice";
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
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { ProfileEditDialog } from "./profile-edit-dialog";

/**
 * One reusable profile: owner, revision, availability, defaults and files.
 * Managed profiles offer Fork through `ManagedNotice`. Independent copies can
 * be edited and deleted. Neither action changes an existing worker.
 */
export function ProfileDetailSheet({
  profileId,
  onClose,
}: {
  profileId: string | null;
  onClose: () => void;
}) {
  // Keep the last id so the body stays rendered while the sheet animates closed.
  const [shownId, setShownId] = useState(profileId);
  if (profileId && profileId !== shownId) setShownId(profileId);
  const { data: profile, isLoading, error } = useAgentProfile(shownId ?? undefined, !!profileId);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // A new key on each open gives the dialog a fresh reviewed revision. Closing
  // keeps the key, so the exit animation still plays.
  const [session, setSession] = useState(0);
  const missing = !!error && "status" in error && error.status === 404;
  // Another profile in the URL, a closed sheet, or a gone profile closes both
  // dialogs, so no dialog acts on a profile the sheet does not show.
  const [dialogsFor, setDialogsFor] = useState(profileId);
  if (profileId !== dialogsFor || (missing && (editing || deleting))) {
    setDialogsFor(profileId);
    setEditing(false);
    setDeleting(false);
  }

  return (
    <Sheet open={!!profileId} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full gap-0 p-0 sm:max-w-2xl">
        <SheetHeader className="border-b border-border px-6 py-4 pr-12">
          <SheetTitle className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="truncate font-mono">{profile?.name ?? "Agent profile"}</span>
            {profile ? <ManagedByBadge managedBy={profile.managedBy} /> : null}
          </SheetTitle>
          <SheetDescription>{profile?.description || "Reusable worker profile"}</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-4">
          {isLoading ? (
            <div className="flex flex-col gap-3">
              <Skeleton className="h-16 rounded-md" />
              <Skeleton className="h-40 rounded-md" />
            </div>
          ) : missing ? (
            <AlertCallout tone="warning" icon={AlertCircle}>
              This profile no longer exists. Workers made from it keep their files.
            </AlertCallout>
          ) : error ? (
            <AlertCallout tone="error" icon={AlertCircle}>
              {agentProfilesErrorMessage(error)}
            </AlertCallout>
          ) : profile ? (
            <ProfileBody
              profile={profile}
              onEdit={() => {
                setSession((n) => n + 1);
                setEditing(true);
              }}
              onDelete={() => {
                setSession((n) => n + 1);
                setDeleting(true);
              }}
            />
          ) : null}
        </div>
      </SheetContent>
      {profile && !missing ? (
        <>
          <ProfileEditDialog
            key={`edit:${profile.id}:${session}`}
            profile={profile}
            open={editing}
            onOpenChange={setEditing}
          />
          <DeleteProfileDialog
            key={`delete:${profile.id}:${session}`}
            profile={profile}
            open={deleting}
            onOpenChange={setDeleting}
            onDeleted={onClose}
          />
        </>
      ) : null}
    </Sheet>
  );
}

function ProfileBody({
  profile,
  onEdit,
  onDelete,
}: {
  profile: AgentProfile;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const editable = profile.canEdit && !profile.managedBy;
  return (
    <>
      <ManagedNotice
        managedBy={profile.managedBy}
        kind="agent-profile"
        id={profile.id}
        name={profile.name}
      />
      <AlertCallout tone="info" icon={Info} role="note">
        A new worker copies this revision once. Later changes apply only to future workers.
      </AlertCallout>
      {profile.available ? null : (
        <AlertCallout tone="warning" icon={AlertCircle} role="note">
          {profile.managedBy
            ? `New workers cannot use this profile. Enable ${profile.managedBy.extensionName} first.`
            : "New workers cannot use this profile."}
        </AlertCallout>
      )}
      {editable ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" size="sm" variant="destructive-outline" onClick={onDelete}>
            <Trash2 className="h-4 w-4" aria-hidden />
            Delete profile
          </Button>
          <Button type="button" size="sm" onClick={onEdit}>
            <Pencil className="h-4 w-4" aria-hidden />
            Edit profile
          </Button>
        </div>
      ) : null}
      <AgentProfilePreview profile={profile} />
    </>
  );
}

function DeleteProfileDialog({
  profile,
  open,
  onOpenChange,
  onDeleted,
}: {
  profile: AgentProfile;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}) {
  const remove = useDeleteAgentProfile();
  // The revision on screen when the dialog opened. A newer one needs a new review.
  const [reviewed] = useState(profile.revision);
  const stale = profile.revision !== reviewed;
  const [error, setError] = useState<string | null>(null);

  function confirm() {
    if (stale) return;
    setError(null);
    remove.mutate(
      { id: profile.id, revision: reviewed },
      {
        onSuccess: () => {
          toast.success(`Deleted ${profile.name}`);
          onOpenChange(false);
          onDeleted();
        },
        onError: (err) => setError(err.message),
      },
    );
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        // A delete in flight keeps the dialog until the server answers.
        if (remove.isPending) return;
        if (!next) setError(null);
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {profile.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            New workers cannot use it after this. Workers made from it keep their files.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {stale ? (
          <AlertCallout tone="warning" icon={AlertCircle} title="This profile changed">
            Revision {profile.revision} replaced revision {reviewed}. Close this dialog and review
            it first.
          </AlertCallout>
        ) : error ? (
          <AlertCallout tone="error" icon={AlertCircle}>
            {error}
          </AlertCallout>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.isPending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={remove.isPending || stale}
            onClick={(event) => {
              // Keep the dialog open until the server answers.
              event.preventDefault();
              confirm();
            }}
          >
            {remove.isPending ? "Deleting…" : "Delete profile"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
