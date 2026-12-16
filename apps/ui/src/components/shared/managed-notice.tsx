import { GitFork, Package } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { AssetForkKind, ManagedBy, Replaces } from "../../api/types";
import { useCanSeeHref } from "../../lib/command-palette/routes-context";
import {
  assetKindNoun,
  extensionHref,
  operatorFieldLabels,
  replacementHref,
} from "../../lib/managed-assets";
import { useCan, useGrantsState } from "../../lib/use-can";
import { AlertCallout } from "../ui/alert-callout";
import { Button } from "../ui/button";
import { ForkAssetDialog } from "./fork-asset-dialog";

// Extension scripts and skills are shared. The server verifies the exact scope.
const COPY_PERMISSION: Record<AssetForkKind, string> = {
  script: "script.global.write",
  skill: "skill.create.swarm",
  schedule: "schedule.write.any",
  workflow: "workflow.write.any",
  "agent-profile": "agent_profile.write",
};

/**
 * The server refuses a schedule or workflow copy from the bare operator key:
 * an automation copy needs a person or a real agent as its caller. A user-token
 * tab stays allowed, and the server checks the person.
 */
const NEEDS_CALLER: ReadonlySet<AssetForkKind> = new Set(["schedule", "workflow"]);

/**
 * Whether this tab may open the Fork dialog for `kind`. `bareKey` is an
 * operator-key tab that the server refuses as the caller of an automation copy.
 */
export function useForkAccess(kind: AssetForkKind) {
  const { operatorTab } = useGrantsState();
  const mayCopy = useCan(COPY_PERMISSION[kind]);
  const bareKey = operatorTab && NEEDS_CALLER.has(kind);
  return { mayCopy, bareKey, canFork: mayCopy && !bareKey };
}

/**
 * Tells the user when an extension owns this asset (with editable operator
 * fields and Fork) or when this copy replaces an extension's version. Renders
 * nothing for an independent asset or an older API.
 */
export function ManagedNotice({
  managedBy,
  replaces,
  systemDefault,
  kind,
  id,
  name,
}: {
  managedBy: ManagedBy | null | undefined;
  replaces?: Replaces | null;
  systemDefault?: boolean;
  kind: AssetForkKind;
  id: string;
  name: string;
}) {
  const [forkOpen, setForkOpen] = useState(false);
  const { mayCopy, bareKey, canFork } = useForkAccess(kind);
  const canSeeHref = useCanSeeHref();
  const noun = assetKindNoun(kind);
  if (!managedBy) {
    if (!replaces || kind === "agent-profile") return null;
    return (
      <div data-testid="replaced-notice">
        <AlertCallout
          tone="neutral"
          icon={Package}
          role="note"
          className="[&_a]:underline [&_a]:underline-offset-2"
          title={
            <>
              Replaces {noun} from extension{" "}
              {canSeeHref(replacementHref(replaces.extensionId, id)) ? (
                <Link to={replacementHref(replaces.extensionId, id)}>{replaces.extensionName}</Link>
              ) : (
                replaces.extensionName
              )}
            </>
          }
        >
          The extension does not update your copy.
          {kind === "skill" &&
            systemDefault &&
            " This default skill is read-only. Fork it to edit the content."}
        </AlertCallout>
      </div>
    );
  }
  const fields = operatorFieldLabels(managedBy);
  const ownerHref = extensionHref(managedBy.extensionId);

  return (
    <div data-testid="managed-notice">
      <AlertCallout
        tone="info"
        icon={Package}
        role="note"
        className="[&_a]:underline [&_a]:underline-offset-2"
        title={
          <>
            Managed by extension{" "}
            {canSeeHref(ownerHref) ? (
              <Link to={ownerHref}>{managedBy.extensionName}</Link>
            ) : (
              managedBy.extensionName
            )}
          </>
        }
        action={
          canFork && (
            <Button type="button" variant="outline" size="sm" onClick={() => setForkOpen(true)}>
              <GitFork aria-hidden="true" />
              Fork
            </Button>
          )
        }
      >
        {fields.length > 0
          ? `You can change ${new Intl.ListFormat("en").format(fields)}.`
          : `You cannot change this ${noun}.`}
        {canFork ? ` Fork this ${noun} to make an editable copy.` : null}
        {mayCopy && bareKey ? " The operator key cannot fork it. Use your own token." : null}
      </AlertCallout>
      {canFork && (
        <ForkAssetDialog
          kind={kind}
          id={id}
          name={name}
          open={forkOpen}
          onOpenChange={setForkOpen}
        />
      )}
    </div>
  );
}
