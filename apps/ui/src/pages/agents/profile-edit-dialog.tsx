import { AlertCircle, RefreshCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useUpdateAgentProfile } from "@/api/hooks/use-agent-profiles";
import type { AgentProfile, AgentProfileUpdateInput } from "@/api/types";
import {
  AGENT_PROFILE_DOCUMENTS,
  type AgentProfileFileField,
} from "@/components/shared/agent-profile-preview";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SettingsRow } from "@/components/ui/settings-row";
import { Textarea } from "@/components/ui/textarea";

interface Draft {
  name: string;
  description: string;
  role: string;
  capabilities: string;
  maxTasks: string;
  files: AgentProfile["files"];
}

const FILE_FIELDS: ReadonlyArray<{ field: AgentProfileFileField; label: string }> = [
  ...AGENT_PROFILE_DOCUMENTS,
  { field: "setupScript", label: "Setup script" },
];

const RESERVED_ROLES = ["lead", "extension"];

function toDraft(profile: AgentProfile): Draft {
  return {
    name: profile.name,
    description: profile.description,
    role: profile.agentDefaults.role,
    capabilities: profile.agentDefaults.capabilities.join("\n"),
    maxTasks: String(profile.agentDefaults.maxTasks),
    files: { ...profile.files },
  };
}

/** One capability per line, so a capability can contain a comma. */
function parseCapabilities(text: string) {
  return text
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Only the fields that differ from the reviewed revision, plus that revision. */
function changes(base: AgentProfile, draft: Draft): AgentProfileUpdateInput | null {
  const input: AgentProfileUpdateInput = { revision: base.revision };
  let changed = false;
  if (draft.name.trim() !== base.name) {
    input.name = draft.name.trim();
    changed = true;
  }
  if (draft.description !== base.description) {
    input.description = draft.description;
    changed = true;
  }
  const defaults: NonNullable<AgentProfileUpdateInput["agentDefaults"]> = {};
  if (draft.role.trim() !== base.agentDefaults.role) defaults.role = draft.role.trim();
  const storedCapabilities = base.agentDefaults.capabilities.join("\n");
  const capabilities = parseCapabilities(draft.capabilities);
  // Untouched text sends nothing, so the stored values stay exact.
  if (draft.capabilities !== storedCapabilities && capabilities.join("\n") !== storedCapabilities)
    defaults.capabilities = capabilities;
  if (Number(draft.maxTasks) !== base.agentDefaults.maxTasks)
    defaults.maxTasks = Number(draft.maxTasks);
  if (Object.keys(defaults).length) {
    input.agentDefaults = defaults;
    changed = true;
  }
  const files: Partial<AgentProfile["files"]> = {};
  for (const { field } of FILE_FIELDS) {
    if (draft.files[field] !== base.files[field]) files[field] = draft.files[field];
  }
  if (Object.keys(files).length) {
    input.files = files;
    changed = true;
  }
  return changed ? input : null;
}

function draftError(draft: Draft): string | null {
  if (!draft.name.trim()) return "Enter a name.";
  const role = draft.role.trim();
  if (!role) return "Enter a role.";
  if (RESERVED_ROLES.includes(role.toLowerCase())) return "Enter a worker role.";
  const maxTasks = Number(draft.maxTasks);
  if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > 100)
    return "Enter max tasks as a whole number from 1 to 100.";
  return null;
}

/**
 * Edit an independent profile. The form keeps the revision it opened with.
 * If a refetch brings a newer revision, Save stays blocked until the user
 * loads it, so a changed revision is never accepted without review.
 * Mount it with a new `key` on each open to capture a fresh base.
 */
export function ProfileEditDialog({
  profile,
  open,
  onOpenChange,
}: {
  /** The latest data from the profile query. */
  profile: AgentProfile;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const update = useUpdateAgentProfile();
  const [base, setBase] = useState(profile);
  const [draft, setDraft] = useState(() => toDraft(profile));
  const [error, setError] = useState<string | null>(null);
  const stale = profile.revision !== base.revision;
  const invalid = draftError(draft);
  const input = changes(base, draft);
  const blocked = stale || !!invalid || !input || update.isPending;

  function loadLatest() {
    setBase(profile);
    setDraft(toDraft(profile));
    setError(null);
  }

  function setFile(field: AgentProfileFileField, value: string) {
    setDraft((prev) => ({ ...prev, files: { ...prev.files, [field]: value } }));
  }

  function submit() {
    if (blocked || !input) return;
    setError(null);
    update.mutate(
      { id: base.id, input },
      {
        onSuccess: (saved) => {
          toast.success(`Saved ${saved.name} as revision ${saved.revision}`);
          onOpenChange(false);
        },
        // The hook refetches the profile after any outcome. A newer revision
        // then shows the stale banner and blocks Save until the user loads it.
        onError: (err) => setError(err.message),
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Edit {base.name}</DialogTitle>
          <DialogDescription>
            Saving creates a new revision. Existing workers keep their own copy.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {stale ? (
            <AlertCallout
              tone="warning"
              icon={AlertCircle}
              title="This profile changed"
              action={
                <Button type="button" size="sm" variant="outline" onClick={loadLatest}>
                  <RefreshCw className="h-4 w-4" aria-hidden />
                  Load revision {profile.revision}
                </Button>
              }
            >
              You opened revision {base.revision}. Load revision {profile.revision} to continue.
              This discards your edits.
            </AlertCallout>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-3">
            <SettingsRow label="Name" htmlFor="profile-edit-name" required>
              <Input
                id="profile-edit-name"
                value={draft.name}
                onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
                className="font-mono"
              />
            </SettingsRow>
            <SettingsRow label="Role" htmlFor="profile-edit-role" required>
              <Input
                id="profile-edit-role"
                value={draft.role}
                onChange={(event) => setDraft((prev) => ({ ...prev, role: event.target.value }))}
              />
            </SettingsRow>
            <SettingsRow label="Max tasks" htmlFor="profile-edit-max-tasks" required>
              <Input
                id="profile-edit-max-tasks"
                type="number"
                inputMode="numeric"
                min={1}
                max={100}
                value={draft.maxTasks}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, maxTasks: event.target.value }))
                }
                className="font-mono tabular-nums"
              />
            </SettingsRow>
          </div>
          <SettingsRow
            label="Capabilities"
            htmlFor="profile-edit-capabilities"
            helper="One per line."
          >
            <Textarea
              id="profile-edit-capabilities"
              value={draft.capabilities}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, capabilities: event.target.value }))
              }
              rows={2}
              spellCheck={false}
            />
          </SettingsRow>
          <SettingsRow label="Description" htmlFor="profile-edit-description">
            <Textarea
              id="profile-edit-description"
              value={draft.description}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, description: event.target.value }))
              }
              rows={2}
            />
          </SettingsRow>
          {FILE_FIELDS.map(({ field, label }) => (
            <SettingsRow
              key={field}
              label={label}
              htmlFor={`profile-edit-${field}`}
              helper={
                field === "setupScript"
                  ? "A new worker runs it only when its creator includes it."
                  : undefined
              }
            >
              <Textarea
                id={`profile-edit-${field}`}
                value={draft.files[field]}
                onChange={(event) => setFile(field, event.target.value)}
                rows={6}
                className="font-mono text-xs"
                spellCheck={false}
              />
            </SettingsRow>
          ))}
          {invalid ? (
            <p role="alert" className="text-xs text-status-error-strong">
              {invalid}
            </p>
          ) : null}
          {error ? (
            <AlertCallout tone="error" icon={AlertCircle}>
              {error}
            </AlertCallout>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={blocked}>
              {update.isPending ? "Saving…" : "Save profile"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
