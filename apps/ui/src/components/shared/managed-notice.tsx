import { GitFork, Package } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { AssetForkKind, ManagedBy } from "../../api/types";
import { assetKindNoun, extensionHref, operatorFieldLabels } from "../../lib/managed-assets";
import { useCan } from "../../lib/use-can";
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
 * Tells the user that an extension owns this asset, which fields they can
 * still change, and offers Fork for everything else. Renders nothing for an
 * unmanaged asset or an older API.
 */
export function ManagedNotice({
  managedBy,
  kind,
  id,
  name,
}: {
  managedBy: ManagedBy | null | undefined;
  kind: AssetForkKind;
  id: string;
  name: string;
}) {
  const [forkOpen, setForkOpen] = useState(false);
  const canFork = useCan(COPY_PERMISSION[kind]);
  if (!managedBy) return null;
  const fields = operatorFieldLabels(managedBy);
  const noun = assetKindNoun(kind);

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
            <Link to={extensionHref(managedBy.extensionId)}>{managedBy.extensionName}</Link>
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
