import { AlertTriangle, CheckCircle2, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { toast } from "sonner";
import { ExtensionRestoreError } from "@/api/client";
import { useReplacedAssets, useRestoreExtensionAsset } from "@/api/hooks/use-extensions";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import type { ReplacedAsset, RestoreAssetResult } from "@/api/types";
import { Alert, AlertDescription } from "@/components/ui/alert";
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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useCanSeeHref } from "@/lib/command-palette/routes-context";
import { assetHref, assetKindNoun, BUILTIN_EXTENSIONS_MIN_VERSION } from "@/lib/managed-assets";
import { scrollBehavior } from "@/lib/scroll-behavior";
import { useGrantsState } from "@/lib/use-can";
import { cn } from "@/lib/utils";

/** Name of the built-in admin role in whoami `grants.roles`. */
const ADMIN_ROLE_NAME = "admin";

/**
 * The server lets the operator key and a user with the admin role and
 * `extension.write` restore (`src/be/extensions/restore-authorization.ts`).
 * A token tab needs a fresh whoami answer that names the admin role: pending,
 * stale or absent grants never show the control.
 */
function useCanRestore(): boolean {
  const state = useGrantsState();
  if (state.operatorTab) return true;
  const grants = state.grants;
  if (state.pending || !state.fresh || !grants) return false;
  return (
    grants.roles.includes(ADMIN_ROLE_NAME) &&
    (grants.grantsAll || grants.verbs.includes("extension.write"))
  );
}

/** Row ID that `replacementHref` in `lib/managed-assets.ts` targets with its fragment. */
function replacementRowId(assetId: string): string {
  return `replacement-${assetId}`;
}

/** Plain names for the package fields the server compares (`PACKAGE_FIELDS`). */
const FIELD_LABELS: Record<string, string> = {
  source: "source code",
  description: "description",
  intent: "intent",
  signatureJson: "signature",
  argsJsonSchema: "argument schema",
  fsMode: "file access",
  name: "name",
  targetType: "target type",
  workflowName: "target workflow",
  taskTemplate: "task prompt",
  taskType: "task type",
  tags: "tags",
  scriptName: "target script",
  scriptArgs: "script arguments",
  requiredParams: "required setup values",
  requires: "required integrations",
  definition: "steps",
  triggerSchema: "trigger input schema",
  content: "instructions",
  scope: "scope",
  systemDefault: "default status",
  allowedTools: "allowed tools",
  model: "model",
  effort: "reasoning effort",
  context: "context setting",
  agent: "agent setting",
  disableModelInvocation: "model invocation setting",
  userInvocable: "user invocation setting",
  sourceUrl: "source link",
  sourceRepo: "source link",
  sourcePath: "source link",
  sourceBranch: "source link",
  sourceHash: "source link",
  isComplex: "complexity flag",
  files: "bundled files",
};

function fieldLabels(fields: readonly string[]): string[] {
  const labels = fields.map(
    (field) => FIELD_LABELS[field] ?? field.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase(),
  );
  return [...new Set(labels)];
}

const LIST_FORMAT = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

/**
 * "Your copy changes the source code and description." With no differing field
 * (for example a missing seed record), state the fact and never claim an edit.
 */
function differenceSentence(item: ReplacedAsset): string {
  const labels = fieldLabels(item.differingFields);
  return labels.length > 0
    ? `Your copy changes the ${LIST_FORMAT.format(labels)}.`
    : "Each compared field equals the extension version.";
}

/** Kinds whose recovery copy starts disabled, so it never runs next to the restored asset. */
const DISABLED_COPY_KINDS: ReadonlySet<ReplacedAsset["kind"]> = new Set([
  "schedule",
  "workflow",
  "skill",
]);

/**
 * Kinds whose copy runs only with a verified creator. The bare operator key is no
 * creator, so each run of its recovery copy pauses until a person or the Lead forks it.
 */
const CALLER_KINDS: ReadonlySet<ReplacedAsset["kind"]> = new Set(["schedule", "workflow"]);

/** Said where the operator key makes a schedule or workflow copy. */
const NO_CREATOR_TEXT =
  "The operator key gives the copy no creator, so each run of the copy pauses. To run it, open the copy with your own token and select Fork.";

/** Scroll a `#replacement-<assetId>` deep link to its row once the row exists. */
function useReplacementDeepLink(items: readonly ReplacedAsset[]): string | null {
  const { hash } = useLocation();
  const target = items.find((item) => hash === `#${replacementRowId(item.assetId)}`);
  const targetId = target ? replacementRowId(target.assetId) : null;

  useEffect(() => {
    if (!targetId) return;
    // The sheet sets focus when it opens. Wait until it has mounted the target.
    const frame = requestAnimationFrame(() => {
      const row = document.getElementById(targetId);
      row?.scrollIntoView({ block: "center", behavior: scrollBehavior() });
      row?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [targetId]);

  return targetId;
}

type RestoredCopy = Pick<ReplacedAsset, "kind" | "assetId"> & {
  name: string;
  recoveryCopyId: string;
  /** The operator key made this schedule or workflow copy, so it has no creator. */
  noCreator: boolean;
};

/**
 * Confirmation for one restore. The parent pins `reviewed` when the dialog
 * opens, and the request sends that revision. `current` is the same asset in
 * the latest list: a different revision, or no row, means the review is stale.
 */
function RestoreDialog({
  reviewed,
  current,
  pending,
  refreshFailed,
  error,
  operatorKey,
  onConfirm,
  onReviewCurrent,
  onClose,
  onCloseAutoFocus,
}: {
  reviewed: ReplacedAsset | null;
  current: ReplacedAsset | null;
  pending: boolean;
  refreshFailed: boolean;
  error: Error | null;
  /** The tab holds the operator key, which gives a new copy no creator. */
  operatorKey: boolean;
  onConfirm: (item: ReplacedAsset) => void;
  onReviewCurrent: (item: ReplacedAsset) => void;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  // Keep the last item so the body stays rendered while the dialog closes.
  const [shown, setShown] = useState(reviewed);
  if (reviewed && reviewed !== shown) setShown(reviewed);
  const item = reviewed ?? shown;
  const open = !!reviewed;

  // Only an open dialog judges staleness: the closing frame after a success
  // has no list row any more.
  const conflict = open && error instanceof ExtensionRestoreError && error.status === 409;
  const newer = open && current && current.reviewRevision !== item?.reviewRevision ? current : null;
  const gone = open && !pending && !current;
  const stale = gone || (!pending && !!newer);
  const noun = item ? assetKindNoun(item.kind) : "asset";

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) onClose();
      }}
    >
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        {item && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle className="[overflow-wrap:anywhere]">
                Restore {item.name}?
              </AlertDialogTitle>
              <AlertDialogDescription>
                {item.extensionName} will manage this {noun} again. Future extension updates will
                apply to it.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm">
              <li>
                The server first saves your current {noun} as a separate recovery copy.
                {DISABLED_COPY_KINDS.has(item.kind) ? " The copy starts disabled." : null}
              </li>
              {operatorKey && CALLER_KINDS.has(item.kind) && <li>{NO_CREATOR_TEXT}</li>}
              <li>
                {item.differingFields.length > 0
                  ? `Then it restores the ${LIST_FORMAT.format(fieldLabels(item.differingFields))} from ${item.extensionName} v${item.version}.`
                  : `No compared field changes. Each one already equals ${item.extensionName} v${item.version}.`}
              </li>
              <li>
                Your settings stay the same. If the extension is disabled, the asset stays paused
                until you enable the extension.
              </li>
            </ul>
            {stale ? (
              <AlertCallout tone="warning" icon={AlertTriangle}>
                {gone
                  ? `${item.name} no longer replaces the extension version.`
                  : `${item.name} or its extension changed. Review the current changes first.`}{" "}
                Nothing was restored.
              </AlertCallout>
            ) : error ? (
              <Alert variant="destructive">
                <AlertDescription>
                  {error.message} {conflict && "Nothing was restored."}
                </AlertDescription>
              </Alert>
            ) : null}
            {refreshFailed && (
              <AlertCallout tone="warning" icon={AlertTriangle}>
                Could not refresh your copies. Reload the page before you restore an asset.
              </AlertCallout>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
              {stale && newer ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={refreshFailed}
                  onClick={() => onReviewCurrent(newer)}
                >
                  Review current changes
                </Button>
              ) : (
                <Button
                  type="button"
                  disabled={pending || stale || conflict || refreshFailed}
                  onClick={() => onConfirm(item)}
                >
                  <RotateCcw aria-hidden="true" />
                  {pending ? "Restoring…" : "Restore extension version"}
                </Button>
              )}
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * "Replaced by your copy": the user copies that replace assets of one built-in
 * extension, each linked to its asset with the changed fields named, and the
 * Restore action for admins and the operator. Renders nothing on an API older
 * than `BUILTIN_EXTENSIONS_MIN_VERSION`, also while the version loads.
 */
export function ExtensionReplacements({
  extensionId,
  active,
}: {
  extensionId: string;
  /** False while the sheet closes: render cached data, fetch nothing. */
  active: boolean;
}) {
  const { supported } = useFeatureGate(BUILTIN_EXTENSIONS_MIN_VERSION);
  const { data, isError, isFetching } = useReplacedAssets({ enabled: supported && active });
  const canRestore = useCanRestore();
  const { operatorTab } = useGrantsState();
  const canSeeHref = useCanSeeHref();
  const restore = useRestoreExtensionAsset(extensionId);
  const [reviewed, setReviewed] = useState<ReplacedAsset | null>(null);
  const [restored, setRestored] = useState<RestoredCopy[]>([]);
  const recoveryLink = useRef<HTMLAnchorElement>(null);
  // Set on success: the closing dialog then focuses the new recovery link,
  // not its trigger, which can disappear with the row.
  const focusRecovery = useRef(false);
  const opener = useRef<HTMLButtonElement | null>(null);

  const items = supported ? (data ?? []).filter((item) => item.extensionId === extensionId) : [];
  const targetId = useReplacementDeepLink(items);
  const current = reviewed
    ? (items.find((item) => item.kind === reviewed.kind && item.assetId === reviewed.assetId) ??
      null)
    : null;

  // An open review keeps the card, so its dialog can say that the row is gone.
  if (!supported) return null;
  if (items.length === 0 && restored.length === 0 && !reviewed && !isError) return null;

  function openReview(item: ReplacedAsset) {
    restore.reset();
    setReviewed(item);
  }

  function confirm(item: ReplacedAsset) {
    restore.mutate(
      { kind: item.kind, assetId: item.assetId, reviewRevision: item.reviewRevision },
      {
        onSuccess: (result: RestoreAssetResult) => {
          setRestored((prev) => [
            {
              kind: item.kind,
              assetId: item.assetId,
              name: result.asset.name,
              recoveryCopyId: result.recoveryCopyId,
              noCreator: operatorTab && CALLER_KINDS.has(item.kind),
            },
            ...prev.filter((copy) => copy.recoveryCopyId !== result.recoveryCopyId),
          ]);
          focusRecovery.current = true;
          setReviewed(null);
          toast.success(`Restored ${result.asset.name}`, {
            description: "The previous version is saved as a recovery copy.",
          });
        },
      },
    );
  }

  return (
    <Card data-testid="extension-replacements">
      <CardHeader>
        <CardTitle>Replaced by your copy</CardTitle>
        <CardDescription>Extension updates leave these copies unchanged.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {isError && (
          <AlertCallout tone="warning" icon={AlertTriangle}>
            Could not refresh your copies. Reload the page before you restore an asset.
          </AlertCallout>
        )}
        {restored.length > 0 && (
          <AlertCallout tone="success" icon={CheckCircle2} role="status">
            <ul className="flex flex-col gap-1">
              {restored.map((copy, index) => (
                <li key={copy.recoveryCopyId} data-testid="extension-restored">
                  Restored <span className="font-mono">{copy.name}</span>. Your previous version is
                  a recovery copy.
                  {copy.noCreator ? ` ${NO_CREATOR_TEXT}` : null}
                  {canSeeHref(assetHref(copy.kind, copy.recoveryCopyId)) ? (
                    <>
                      {" "}
                      <Link
                        ref={index === 0 ? recoveryLink : undefined}
                        to={assetHref(copy.kind, copy.recoveryCopyId)}
                        data-testid="extension-recovery-copy-link"
                        className="font-medium underline underline-offset-2"
                      >
                        Open recovery copy
                      </Link>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          </AlertCallout>
        )}
        {items.length > 0 && (
          <ul className="flex flex-col divide-y divide-border-subtle">
            {items.map((item) => {
              const rowId = replacementRowId(item.assetId);
              const nameId = `${rowId}-name`;
              return (
                <li
                  key={`${item.kind}:${item.assetId}`}
                  id={rowId}
                  tabIndex={-1}
                  data-testid="extension-replacement"
                  data-kind={item.kind}
                  data-asset-id={item.assetId}
                  className={cn(
                    "-mx-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-md px-2 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                    targetId === rowId && "bg-muted",
                  )}
                >
                  <div className="flex min-w-0 basis-full flex-col gap-1 sm:flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <Badge variant="outline" size="tag">
                        {assetKindNoun(item.kind)}
                      </Badge>
                      {canSeeHref(assetHref(item.kind, item.assetId)) ? (
                        <Link
                          id={nameId}
                          to={assetHref(item.kind, item.assetId)}
                          className="min-w-0 font-mono text-sm underline-offset-2 [overflow-wrap:anywhere] hover:underline"
                        >
                          {item.name}
                        </Link>
                      ) : (
                        <span
                          id={nameId}
                          className="min-w-0 font-mono text-sm [overflow-wrap:anywhere]"
                        >
                          {item.name}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">{differenceSentence(item)}</p>
                  </div>
                  {canRestore && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-describedby={nameId}
                      disabled={restore.isPending || isError || isFetching}
                      onClick={(event) => {
                        opener.current = event.currentTarget;
                        openReview(item);
                      }}
                    >
                      <RotateCcw aria-hidden="true" />
                      Restore
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {items.length > 0 && !canRestore && (
          <p className="text-xs text-muted-foreground">
            An admin can restore the extension version.
          </p>
        )}
      </CardContent>
      <RestoreDialog
        // A role change on a whoami refetch closes an open review.
        reviewed={canRestore ? reviewed : null}
        current={current}
        pending={restore.isPending}
        refreshFailed={isError}
        error={restore.error}
        operatorKey={operatorTab}
        onConfirm={confirm}
        onReviewCurrent={openReview}
        onClose={() => setReviewed(null)}
        onCloseAutoFocus={(event) => {
          const target = focusRecovery.current ? recoveryLink.current : opener.current;
          focusRecovery.current = false;
          if (!active) return;
          event.preventDefault();
          if (target?.isConnected && !target.matches(":disabled")) target.focus();
          else document.getElementById(`extension-content-${extensionId}`)?.focus();
        }}
      />
    </Card>
  );
}
