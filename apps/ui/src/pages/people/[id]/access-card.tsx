import { AlertCircle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useRbacRoles, useSetUserRoles, useUserRoles } from "@/api/hooks/use-rbac-roles";
import type { RbacRole, User } from "@/api/types";
import { RoleSelect } from "@/components/shared/role-select";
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
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { SettingsRow } from "@/components/ui/settings-row";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useCurrentUser } from "@/contexts/current-user-context";
import { applyRoleChange, isOperatorGranted, mainRoles, type RoleChange } from "@/lib/rbac-roles";
import { useGrantsState, useIsAdmin } from "@/lib/use-can";

/** Refusals that the API answers with a bare code. */
const ERROR_TEXT: Record<string, string> = {
  last_admin: "This is the last active admin. Make someone else an admin first.",
  roles_changed: "Someone else changed these roles. Check them and try again.",
};

function errorText(error: Error): string {
  return ERROR_TEXT[error.message] ?? error.message;
}

function ErrorCallout({ children }: { children: string }) {
  return (
    <AlertCallout tone="error" icon={AlertCircle}>
      {children}
    </AlertCallout>
  );
}

const MAIN_ROLE_ID = "main-role";
const extraRoleId = (role: RbacRole) => `extra-role-${role.id}`;

function ExtraRole({
  role,
  checked,
  disabled,
  busy,
  note,
  onCheckedChange,
}: {
  role: RbacRole;
  checked: boolean;
  disabled: boolean;
  /** A write runs. The switch ignores input but keeps the keyboard focus. */
  busy: boolean;
  /** Why the role cannot be added here. */
  note?: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = extraRoleId(role);
  return (
    <div className="flex items-start justify-between gap-4 p-3">
      <div className="min-w-0 space-y-1">
        <Label htmlFor={id}>{role.name}</Label>
        <p id={`${id}-help`} className="text-xs text-muted-foreground">
          {role.description}
          {note ? <span className="block font-medium">{note}</span> : null}
        </p>
      </div>
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        aria-disabled={busy || undefined}
        onCheckedChange={(on) => {
          if (!busy) onCheckedChange(on);
        }}
        aria-describedby={`${id}-help`}
        className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
      />
    </div>
  );
}

/** The roles that decide what the person can do: one main role plus extras. Each change saves on its own. */
export function AccessCard({ user }: { user: User }) {
  const catalog = useRbacRoles();
  const stored = useUserRoles(user.id);
  const save = useSetUserRoles(user.id);
  const { operatorTab } = useGrantsState();
  const { userId: ownId, state: identityState } = useCurrentUser();
  // On a user token, wait for whoami: a change to your own role asks first.
  const identified = operatorTab || ownId !== null;
  // whoami answered without a person (it failed, or the API is too old).
  const unidentified = !identified && identityState !== "pending";
  const isAdmin = useIsAdmin();
  const canEdit = isAdmin && identified;
  // The role to confirm stays while the dialog closes, so its text does not blank.
  const [toConfirm, setToConfirm] = useState<{ role: RbacRole; change: RoleChange } | null>(null);
  const [confirming, setConfirming] = useState(false);

  const held = stored.data?.roles ?? [];
  const listed = catalog.data?.roles ?? [];
  // A role the catalog does not list stays visible while the person holds it.
  const roles = [
    ...listed,
    ...held.filter((role) => !listed.some((other) => other.name === role.name)),
  ];
  // While a write runs, the controls show what was picked.
  const names =
    save.isPending && save.variables
      ? applyRoleChange(save.variables.held, save.variables.change)
      : held.map((role) => role.name);
  const mains = roles.filter((role) => role.primary && names.includes(role.name));
  // Older data can hold several main roles: pick one first.
  const main = mains.length === 1 ? mains[0] : undefined;

  // An admin on their own token loses access with the write.
  const givesUpAdmin =
    !operatorTab && user.id === ownId && held.some((role) => role.primary && role.grantsAll);

  function apply(change: RoleChange) {
    save.mutate(
      { held, change },
      {
        onSuccess: () => {
          setConfirming(false);
          toast.success("Roles saved");
        },
      },
    );
  }

  function request(name: string, change: RoleChange) {
    const role = roles.find((candidate) => candidate.name === name);
    if (!role) return;
    // Adding this role revokes the person's credentials: ask first.
    const revokes = isOperatorGranted(role) && !names.includes(name);
    if (revokes || (givesUpAdmin && "main" in change && !role.grantsAll)) {
      save.reset();
      setToConfirm({ role, change });
      setConfirming(true);
    } else {
      apply(change);
    }
  }

  const loadError = stored.error ?? catalog.error;
  // The refusal shows under the control that was changed.
  const refused = save.error && !confirming ? errorText(save.error) : undefined;
  const refusedMain = save.variables !== undefined && "main" in save.variables.change;
  const confirmsRevoke = toConfirm !== null && isOperatorGranted(toConfirm.role);

  return (
    <Card>
      <CardContent className="space-y-5 p-5">
        <div className="space-y-1">
          <h2 className="text-sm font-semibold tracking-tight">Access</h2>
          <p className="text-xs text-muted-foreground">
            {unidentified
              ? "Could not check your account. Reload to try again."
              : !identified
                ? "Checking your account…"
                : isAdmin
                  ? "Changes save right away."
                  : "Only an admin can change roles."}
          </p>
        </div>
        {!stored.isFetchedAfterMount || !catalog.isFetchedAfterMount ? (
          <Skeleton className="h-80" />
        ) : !stored.data || !catalog.data ? (
          <ErrorCallout>{`Failed to load roles: ${loadError?.message ?? "no data"}`}</ErrorCallout>
        ) : (
          <>
            <SettingsRow
              label="Main role"
              htmlFor={MAIN_ROLE_ID}
              helper={
                mains.length > 1
                  ? `Holds ${mains.map((role) => role.name).join(" and ")}. Pick one.`
                  : main?.description
              }
            >
              <RoleSelect
                id={MAIN_ROLE_ID}
                value={main?.name}
                roles={mainRoles(roles)}
                placeholder="Pick a role"
                disabled={!canEdit}
                busy={save.isPending}
                onValueChange={(name) => request(name, { main: name })}
                className="sm:max-w-80"
              />
            </SettingsRow>
            {refused && refusedMain ? <ErrorCallout>{refused}</ErrorCallout> : null}
            <fieldset className="min-w-0">
              <legend className="mb-2 text-sm leading-none font-medium">Extra roles</legend>
              <div className="divide-y rounded-md border">
                {roles
                  .filter((role) => !role.primary)
                  .map((role) => {
                    const operatorOnly =
                      isOperatorGranted(role) &&
                      !operatorTab &&
                      !held.some((other) => other.name === role.name);
                    return (
                      <ExtraRole
                        key={role.id}
                        role={role}
                        checked={names.includes(role.name)}
                        disabled={!canEdit || operatorOnly || !main}
                        busy={save.isPending}
                        note={operatorOnly ? "Only the operator key can add this role." : undefined}
                        onCheckedChange={(on) => request(role.name, { extra: role.name, on })}
                      />
                    );
                  })}
              </div>
            </fieldset>
            {refused && !refusedMain ? <ErrorCallout>{refused}</ErrorCallout> : null}
          </>
        )}
      </CardContent>

      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          // The running write reports its result in the dialog.
          if (open || save.isPending) return;
          save.reset();
          setConfirming(false);
        }}
      >
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            // The dialog has no trigger: focus goes back to the control that opened it.
            event.preventDefault();
            if (!toConfirm) return;
            const { role, change } = toConfirm;
            document.getElementById("main" in change ? MAIN_ROLE_ID : extraRoleId(role))?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmsRevoke ? `Add ${toConfirm?.role.name}?` : "Give up your admin access?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmsRevoke
                ? `This revokes every access token of ${user.name}, and their unused invite and connector codes. Their next token must come from the operator key.`
                : `Your role becomes ${toConfirm?.role.name}. Only another admin or the operator key can undo this.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {save.error ? <ErrorCallout>{errorText(save.error)}</ErrorCallout> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={save.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={save.isPending}
              onClick={(event) => {
                // Keep the dialog open until the server answers.
                event.preventDefault();
                if (toConfirm) apply(toConfirm.change);
              }}
            >
              {save.isPending ? "Saving…" : confirmsRevoke ? "Add role" : "Change my role"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
