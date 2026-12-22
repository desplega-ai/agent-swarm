import { KeyRound, ShieldAlert } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useChangeExtensionRuntimeGrants } from "@/api/hooks/use-extensions";
import type {
  Extension,
  ExtensionIdentityMode,
  ExtensionVersion,
  ExtensionVersionRuntimeOperations,
} from "@/api/types";
import { AlertCallout } from "@/components/ui/alert-callout";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { InfoTip } from "@/components/ui/info-tip";
import { useCurrentUser } from "@/contexts/current-user-context";
import {
  describeRuntimeOperation,
  draftChange,
  draftSelection,
  EMPTY_DRAFT,
  GRANT_LIMIT_NOTE,
  type GrantDraft,
  grantAndActivatePlan,
  grantsApply,
  isGrantable,
  overGrantLimit,
  toggleDraft,
  unionOperations,
} from "@/lib/runtime-operations";
import { useCan, useGrantsState } from "@/lib/use-can";

const SCAN_NOTE =
  "From a scan of the version's code. A call that the scan misses is still denied at run time.";

/** The operations one version needs and lacks: ungranted plus those no grant allows. */
export function missingOperations(ops: ExtensionVersionRuntimeOperations | null | undefined) {
  return ops ? unionOperations(ops.ungranted, ops.unsupported) : [];
}

function OperationStatus({
  used,
  granted,
  applies,
}: {
  used: boolean;
  granted: boolean;
  /** False when the version runs as the legacy agent: a missing grant is no problem there. */
  applies: boolean;
}) {
  if (granted && used)
    return (
      <Badge variant="outline" size="tag">
        granted
      </Badge>
    );
  if (granted) {
    return (
      <Badge variant="outline" size="tag" className="text-muted-foreground">
        granted, not used
      </Badge>
    );
  }
  if (!applies) {
    return (
      <Badge variant="outline" size="tag" className="text-muted-foreground">
        Not needed yet
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      size="tag"
      className="border-status-warning/30 text-status-warning-strong"
    >
      not granted
    </Badge>
  );
}

/**
 * The operations of one version, each with its grant. An admin ticks the
 * grants and saves them for exactly this version and content. When the grants
 * do not apply (the version runs as the legacy agent), the list is read-only.
 */
function VersionGrants({
  extensionId,
  ops,
  canGrant,
  applies,
  active,
}: {
  extensionId: string;
  ops: ExtensionVersionRuntimeOperations;
  canGrant: boolean;
  /** See `grantsApply`. */
  applies: boolean;
  active: boolean;
}) {
  const save = useChangeExtensionRuntimeGrants(extensionId);
  // Unsaved ticks, relative to the grants the server reports now: a refetch that shows another
  // admin's change keeps it, and a save sends only these operations.
  const [draft, setDraft] = useState<GrantDraft>(EMPTY_DRAFT);
  const [error, setError] = useState<string | null>(null);
  const selected = draftSelection(ops.granted, draft);
  const change = draftChange(ops.granted, draft);
  const rows = unionOperations(ops.used, ops.granted);
  const changed = change.add.length > 0 || change.remove.length > 0;
  const editable = canGrant && applies;
  const selectionOverLimit = overGrantLimit(selected);
  const allUsedOverLimit = overGrantLimit(unionOperations(ops.granted, ops.ungranted));
  const unsupportedNote = !applies
    ? "No grant allows this call. This version runs as the legacy agent, so grants do not apply to it."
    : active
      ? "No grant allows this call. Each call is denied."
      : "No grant allows this call. Each call is denied once this version is active.";

  function toggle(operation: string, checked: boolean) {
    setDraft(toggleDraft(draft, operation, checked, ops.granted));
  }

  function submit({ add, remove }: GrantDraft) {
    setError(null);
    save.mutate(
      { version: ops.version, contentHash: ops.contentHash, add, remove },
      {
        // The mutation resolves after the refetch, so the ticks do not flash back.
        onSuccess: () => {
          setDraft(EMPTY_DRAFT);
          toast.success(`Saved the grants of v${ops.version}`);
        },
        onError: (err) => setError(err.message),
      },
    );
  }

  if (rows.length === 0 && ops.unsupported.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Its code calls no operation that needs a grant.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2" data-testid={`runtime-grants-v${ops.version}`}>
      <ul className="flex flex-col divide-y divide-border rounded-md border">
        {rows.map((operation) => {
          const used = ops.used.includes(operation);
          const granted = ops.granted.includes(operation);
          const id = `grant-${ops.version}-${operation}`;
          return (
            <li
              key={operation}
              data-testid="runtime-operation"
              className="flex min-w-0 items-center gap-3 px-3 py-2"
            >
              {editable ? (
                <Checkbox
                  id={id}
                  checked={selected.includes(operation)}
                  disabled={save.isPending}
                  onCheckedChange={(value) => toggle(operation, value === true)}
                  aria-label={`Grant ${operation} to v${ops.version}`}
                />
              ) : null}
              <label htmlFor={editable ? id : undefined} className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-mono text-xs">{operation}</span>
                <span className="text-xs text-muted-foreground">
                  {describeRuntimeOperation(operation)}
                </span>
              </label>
              <OperationStatus used={used} granted={granted} applies={applies} />
            </li>
          );
        })}
        {ops.unsupported.map((operation) => (
          <li
            key={operation}
            data-testid="runtime-operation"
            className="flex min-w-0 items-center gap-3 px-3 py-2"
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-mono text-xs">{operation}</span>
              <span className="text-xs text-muted-foreground">{unsupportedNote}</span>
            </span>
            <Badge
              variant="outline"
              size="tag"
              className={
                applies
                  ? "border-status-error/30 text-status-error-strong"
                  : "text-muted-foreground"
              }
            >
              cannot be granted
            </Badge>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {editable && (selectionOverLimit || (ops.ungranted.length > 0 && allUsedOverLimit)) && (
        <p className="text-xs text-muted-foreground" data-testid="grant-limit-note">
          {GRANT_LIMIT_NOTE}
        </p>
      )}
      {editable ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {ops.ungranted.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={save.isPending || allUsedOverLimit}
              onClick={() => submit({ add: ops.ungranted, remove: [] })}
            >
              Grant all used
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            disabled={!changed || selectionOverLimit || save.isPending}
            onClick={() => submit(change)}
          >
            Save grants
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * How the extension runs, and the runtime operations of its active and staged
 * versions with their grants. An admin's activation of the staged version
 * grants what its code uses in the same step. Admins also change the grants;
 * everyone else reads them.
 */
export function RuntimeAccessCard({
  extension,
  active,
  staged,
  stagedIdentityMode,
  busy = false,
  onActivate,
}: {
  extension: Extension;
  active: ExtensionVersionRuntimeOperations | null;
  staged: ExtensionVersionRuntimeOperations | null;
  /** `identityMode` of the staged version row, when the version list has loaded. */
  stagedIdentityMode?: ExtensionIdentityMode;
  busy?: boolean;
  /** Activate a version. Without it, the staged section offers no activation. */
  onActivate?: (version: number) => void;
}) {
  const canGrant = useCan("extension.grant");
  const canActivate = useCan("extension.activate");
  const { operatorTab } = useGrantsState();
  const principal = extension.identityMode === "principal";
  const activeApplies = grantsApply(extension.identityMode, { active: true });
  const stagedApplies = grantsApply(extension.identityMode, {
    active: false,
    identityMode: stagedIdentityMode,
  });
  const activeMissing = activeApplies ? missingOperations(active) : [];
  const legacyNote =
    "It runs as the legacy agent, so grants do not apply now. An upgrade keeps the operations that its code uses today, except those that give an extension less access and those that an admin removed. Any other operation keeps the new version staged.";

  return (
    <Card data-testid="extension-runtime-access">
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          Runtime access
          <InfoTip content={SCAN_NOTE} />
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="flex flex-col gap-1" data-testid="extension-identity">
          <div className="flex items-center gap-2">
            <KeyRound className="size-4 text-muted-foreground" aria-hidden="true" />
            <span className="text-sm font-medium">
              {principal ? "Runs as itself" : "Runs as a legacy agent"}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {principal ? (
              "Its hooks and scripts act as the extension. They can call only the operations granted to the active version, and their own state."
            ) : (
              <>
                It acts through its agent <code className="font-mono">ext:{extension.name}</code>,
                with that agent&apos;s access.
              </>
            )}
          </p>
          {(activeApplies || (staged !== null && stagedApplies)) && (
            <p className="text-xs text-muted-foreground" data-testid="app-grants-note">
              People and agents who can use this extension&apos;s apps can use these grants through
              app actions and syncs.
            </p>
          )}
        </div>

        {activeMissing.length > 0 && (
          <AlertCallout tone="warning" icon={ShieldAlert} role="note" title="Needs grants">
            Its code calls {activeMissing.length === 1 ? "an operation" : "operations"} that it is
            not granted. Each call is denied, and the denials count toward auto-disable.
          </AlertCallout>
        )}

        {active && (
          <section className="flex flex-col gap-2">
            <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Active v{active.version}
            </h4>
            {!activeApplies && <p className="text-xs text-muted-foreground">{legacyNote}</p>}
            <VersionGrants
              key={`${active.version}:${active.contentHash}`}
              extensionId={extension.id}
              ops={active}
              canGrant={canGrant}
              applies={activeApplies}
              active
            />
          </section>
        )}

        {staged && (
          <section className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Staged v{staged.version}, not active yet
              </h4>
              {onActivate && canActivate && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => onActivate(staged.version)}
                >
                  Activate v{staged.version}
                </Button>
              )}
            </div>
            <p className="text-xs text-muted-foreground" data-testid="staged-grants-note">
              {!stagedApplies
                ? legacyNote
                : overGrantLimit(unionOperations(staged.granted, staged.ungranted))
                  ? `Its activation grants nothing: the operations its code uses exceed the limit. ${GRANT_LIMIT_NOTE}`
                  : canGrant
                    ? "Activating it grants the operations its code uses, in the same step."
                    : "An admin's activation grants the operations its code uses, in the same step."}
            </p>
            <VersionGrants
              key={`${staged.version}:${staged.contentHash}`}
              extensionId={extension.id}
              ops={staged}
              canGrant={canGrant}
              applies={stagedApplies}
              active={false}
            />
          </section>
        )}

        {!canGrant && (activeApplies || (staged !== null && stagedApplies)) && (
          <p className="text-xs text-muted-foreground">Only an admin can change grants.</p>
        )}
        {canGrant && operatorTab && <OperatorKeyNote action="change grants" />}
      </CardContent>
    </Card>
  );
}

/** The API records an operator-key tab as the user picked in it, who must be an admin with RBAC on. */
export function OperatorKeyNote({ action }: { action: string }) {
  const { user } = useCurrentUser();
  return (
    <p className="text-xs leading-5 text-muted-foreground" data-testid="operator-key-note">
      {user
        ? `You use the operator key as ${user.name}. With RBAC on, only an admin can ${action}, and the change is recorded under that name.`
        : `You use the operator key. With RBAC on, only an admin can ${action}: pick who you are in the user menu first.`}
    </p>
  );
}

/**
 * Activation refused with 409 `runtime_grants_missing`. Lists the operations,
 * then offers "Grant and activate" (admins) or an activation without them.
 * An admin's activation grants what it can by itself, so an admin sees this
 * only for an operation that no grant allows (or the grant limit). "Grant and
 * activate anyway" then grants the supported operations that the code uses,
 * because a forced activation grants nothing.
 */
export function GrantsMissingDialog({
  extensionId,
  missing,
  versions,
  busy,
  onActivate,
  onClose,
}: {
  extensionId: string;
  /** From the 409: the missing operations, and the grants that the version has and lacks now. */
  missing: { version: number; operations: string[]; granted: string[]; ungranted: string[] } | null;
  versions: ExtensionVersion[];
  busy: boolean;
  /** Activate the version, with `force` to skip the grant check. */
  onActivate: (version: number, force: boolean) => void;
  onClose: () => void;
}) {
  const canGrant = useCan("extension.grant");
  const save = useChangeExtensionRuntimeGrants(extensionId);
  const [error, setError] = useState<string | null>(null);
  const operations = missing?.operations ?? [];
  const plan = grantAndActivatePlan({
    operations,
    granted: missing?.granted,
    ungranted: missing?.ungranted,
  });
  const pending = busy || save.isPending;

  function grantAndActivate() {
    if (!missing) return;
    const stored = versions.find((v) => v.version === missing.version);
    if (!stored) {
      setError(`Version ${missing.version} is not in the version list. Reload the page.`);
      return;
    }
    setError(null);
    // Add only: a grant that another admin set or revoked since the 409 stays as it is.
    save.mutate(
      { version: missing.version, contentHash: stored.contentHash, add: plan.add },
      {
        onSuccess: () => onActivate(missing.version, plan.force),
        onError: (err) => setError(err.message),
      },
    );
  }

  return (
    <AlertDialog open={missing !== null} onOpenChange={(open) => !open && !pending && onClose()}>
      {/* Wider than the default: the three footer buttons fit on one row. */}
      <AlertDialogContent
        data-testid="grants-missing-dialog"
        className="data-[size=default]:sm:max-w-xl"
      >
        <AlertDialogHeader>
          <AlertDialogTitle>v{missing?.version} needs runtime grants</AlertDialogTitle>
          <AlertDialogDescription>
            This version runs as the extension itself. Its code calls these operations, and they are
            not granted to it. Without a grant, each call is denied and counts toward auto-disable.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="flex flex-col gap-1.5 text-sm">
          {operations.map((operation) => (
            <li key={operation} className="flex min-w-0 items-baseline gap-2">
              <span className="font-mono text-xs">{operation}</span>
              <span className="min-w-0 text-xs text-muted-foreground">
                {isGrantable(operation)
                  ? describeRuntimeOperation(operation)
                  : "Cannot be granted. Each call stays denied."}
              </span>
            </li>
          ))}
        </ul>
        {!canGrant && (
          <p className="text-xs text-muted-foreground">
            Only an admin can grant them. An admin&apos;s activation grants them in the same step.
          </p>
        )}
        {canGrant && plan.add.length > 0 && plan.overLimit && (
          <p className="text-xs text-muted-foreground" data-testid="grants-missing-plan">
            v{missing?.version} would hold more grants than the limit. {GRANT_LIMIT_NOTE}
          </p>
        )}
        {canGrant && plan.add.length > 0 && !plan.overLimit && plan.force && (
          <p className="text-xs text-muted-foreground" data-testid="grants-missing-plan">
            Grant and activate anyway grants {plan.add.join(", ")} and activates the version. Each
            call to an operation that cannot be granted stays denied.
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <Button
            type="button"
            variant="destructive-outline"
            disabled={pending || !missing}
            onClick={() => missing && onActivate(missing.version, true)}
          >
            Activate without grants
          </Button>
          {canGrant && plan.add.length > 0 && !plan.overLimit && (
            <Button type="button" disabled={pending} onClick={grantAndActivate}>
              {plan.force ? "Grant and activate anyway" : "Grant and activate"}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
