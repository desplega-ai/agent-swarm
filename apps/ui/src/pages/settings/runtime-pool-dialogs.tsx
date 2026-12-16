import { AlertCircle } from "lucide-react";
import { useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { RuntimePoolApiError } from "@/api/client";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useCreateRuntimePoolAgent, useDeleteRuntimePool } from "@/api/hooks/use-runtime-pools";
import type { ProviderName, RuntimePool } from "@/api/types";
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SettingsRow } from "@/components/ui/settings-row";
import { Switch } from "@/components/ui/switch";
import { HARNESS_LABEL, LOCAL_HARNESSES } from "@/lib/agent-runtime-models";
import { MANAGED_ASSETS_MIN_VERSION } from "@/lib/managed-assets";
import { useCanRequest } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { PoolAgentProfilePicker, type ProfilePickerStatus } from "./pool-agent-profile-picker";
import { NumberField, optionalInt } from "./runtime-pool-fields";
import { RUNTIME_POOLS_PATH } from "./runtime-pools-shared";

/** Where a new pool worker starts. The choices are mutually exclusive. */
type AgentSource = "blank" | "profile" | "template";

const SOURCE_OPTIONS = [
  { value: "blank", label: "Blank" },
  { value: "profile", label: "Profile" },
  { value: "template", label: "Template ID" },
] as const satisfies ReadonlyArray<{ value: AgentSource; label: string }>;

const NO_PICKER_STATUS: ProfilePickerStatus = { blocker: "Pick a profile.", defaultMaxTasks: null };

export function CreateAgentDialog({
  poolId,
  open,
  onOpenChange,
}: {
  poolId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const create = useCreateRuntimePoolAgent(poolId);
  // Older APIs keep the plain template input and no profile picker.
  const profilesSupported = useFeatureGate(MANAGED_ASSETS_MIN_VERSION).supported;
  // The server needs `agent_profile.read` to create a worker from a profile.
  const canReadProfiles = useCanRequest("agent_profile.read");
  const sourceOptions = canReadProfiles
    ? SOURCE_OPTIONS
    : SOURCE_OPTIONS.filter((option) => option.value !== "profile");
  const [source, setSource] = useState<AgentSource>("blank");
  const [profileId, setProfileId] = useState("");
  const [acceptedRevision, setAcceptedRevision] = useState<number | null>(null);
  const [includeSetupScript, setIncludeSetupScript] = useState(false);
  const [pickerStatus, setPickerStatus] = useState<ProfilePickerStatus>(NO_PICKER_STATUS);
  const [name, setName] = useState("");
  const [harness, setHarness] = useState<ProviderName | "default">("default");
  const [maxTasks, setMaxTasks] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [isLead, setIsLead] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const maxTasksValue = optionalInt(maxTasks, 1);
  const maxTasksInvalid = maxTasksValue === undefined || (maxTasksValue ?? 0) > 100;
  const effectiveSource: AgentSource = !profilesSupported
    ? "template"
    : source === "profile" && !canReadProfiles
      ? "blank"
      : source;
  const useProfile = effectiveSource === "profile";
  const profileBlocker = useProfile ? pickerStatus.blocker : null;
  // The Template ID choice needs an ID. Older APIs keep the field optional.
  const templateMissing = profilesSupported && source === "template" && !templateId.trim();
  const canSubmit =
    !!name.trim() && !maxTasksInvalid && !profileBlocker && !templateMissing && !create.isPending;

  const acceptRevision = useCallback((revision: number) => {
    setAcceptedRevision(revision);
    // Setup approval belongs to one reviewed revision.
    setIncludeSetupScript(false);
  }, []);

  function pickProfile(id: string) {
    setProfileId(id);
    setAcceptedRevision(null);
    setIncludeSetupScript(false);
  }

  function reset() {
    setName("");
    setHarness("default");
    setMaxTasks("");
    setTemplateId("");
    setIsLead(false);
    setError(null);
    setSource("blank");
    pickProfile("");
    setPickerStatus(NO_PICKER_STATUS);
  }

  /** Every way out (Cancel, Escape, overlay, success) clears the draft. */
  function close() {
    reset();
    onOpenChange(false);
  }

  function submit() {
    if (!canSubmit) return;
    if (useProfile && (!profileId || acceptedRevision === null)) return;
    setError(null);
    create.mutate(
      {
        name: name.trim(),
        ...(isLead ? { isLead: true } : {}),
        ...(harness !== "default" ? { harnessProvider: harness } : {}),
        ...(typeof maxTasksValue === "number" ? { maxTasks: maxTasksValue } : {}),
        ...(effectiveSource === "template" && templateId.trim()
          ? { templateId: templateId.trim() }
          : {}),
        ...(useProfile && acceptedRevision !== null
          ? {
              agentProfile: {
                id: profileId,
                revision: acceptedRevision,
                ...(includeSetupScript ? { includeSetupScript: true } : {}),
              },
            }
          : {}),
      },
      {
        onSuccess: (agent) => {
          toast.success(
            useProfile
              ? `Created ${agent.name} from revision ${acceptedRevision}`
              : `Created ${agent.name}`,
          );
          close();
        },
        onError: (err) => {
          setError(err.message);
        },
      },
    );
  }

  const templateField = (
    <SettingsRow
      label="Template ID"
      htmlFor="pool-agent-template"
      required={profilesSupported}
      helper={
        profilesSupported
          ? "The remote agent template to start from."
          : "Optional. The agent template to start from."
      }
    >
      <Input
        id="pool-agent-template"
        value={templateId}
        onChange={(event) => setTemplateId(event.target.value)}
        className="font-mono"
      />
    </SettingsRow>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
        else onOpenChange(true);
      }}
    >
      <DialogContent
        className={cn(useProfile && profileId && "max-h-[90dvh] overflow-y-auto sm:max-w-2xl")}
      >
        <DialogHeader>
          <DialogTitle>Create agent on this pool</DialogTitle>
          <DialogDescription>
            The agent starts offline. It comes online when the pool starts a runtime for it.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {profilesSupported ? (
            <div className="space-y-2">
              <Label id="pool-agent-source-label">Start from</Label>
              <SegmentedControl
                aria-labelledby="pool-agent-source-label"
                value={effectiveSource}
                options={sourceOptions}
                onValueChange={(next) => {
                  setSource(next);
                  setError(null);
                }}
              />
            </div>
          ) : null}
          {useProfile ? (
            <PoolAgentProfilePicker
              profileId={profileId}
              onProfileIdChange={pickProfile}
              acceptedRevision={acceptedRevision}
              onAcceptRevision={acceptRevision}
              includeSetupScript={includeSetupScript}
              onIncludeSetupScriptChange={setIncludeSetupScript}
              onStatusChange={setPickerStatus}
            />
          ) : null}
          {profilesSupported && source === "template" ? templateField : null}
          <SettingsRow label="Name" htmlFor="pool-agent-name" required>
            <Input
              id="pool-agent-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
            />
          </SettingsRow>
          <SettingsRow label="Harness" htmlFor="pool-agent-harness">
            <Select
              value={harness}
              onValueChange={(v) => setHarness(v as ProviderName | "default")}
            >
              <SelectTrigger id="pool-agent-harness" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="default">Swarm default</SelectItem>
                {LOCAL_HARNESSES.map((h) => (
                  <SelectItem key={h} value={h}>
                    {HARNESS_LABEL[h]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsRow>
          <NumberField
            id="pool-agent-max-tasks"
            label="Max tasks"
            value={maxTasks}
            onChange={setMaxTasks}
            error={
              maxTasksInvalid ? "Enter a whole number from 1 to 100, or leave blank." : undefined
            }
            helper={
              useProfile && pickerStatus.defaultMaxTasks !== null
                ? `Blank uses the profile default (${pickerStatus.defaultMaxTasks}).`
                : "Blank uses the default."
            }
          />
          {profilesSupported ? null : templateField}
          <SettingsRow label="Lead" htmlFor="pool-agent-lead" helper="A swarm has one lead.">
            <Switch id="pool-agent-lead" checked={isLead} onCheckedChange={setIsLead} />
          </SettingsRow>
          {error ? (
            <AlertCallout tone="error" icon={AlertCircle}>
              {error}
            </AlertCallout>
          ) : null}
          {profileBlocker ? (
            <p className="text-xs text-muted-foreground">{profileBlocker}</p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {create.isPending ? "Creating…" : "Create agent"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DeletePoolDialog({
  pool,
  open,
  onOpenChange,
}: {
  pool: RuntimePool;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const remove = useDeleteRuntimePool(pool.id);
  // A 409 can require runtime teardown or forced unbinding.
  const [needsForce, setNeedsForce] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function confirm() {
    setError(null);
    remove.mutate(needsForce, {
      onSuccess: () => {
        toast.success(`Deleted ${pool.name}`);
        onOpenChange(false);
        void navigate(RUNTIME_POOLS_PATH);
      },
      onError: (err) => {
        if (err instanceof RuntimePoolApiError && err.status === 409 && !needsForce) {
          setNeedsForce(true);
          return;
        }
        setError(err.message);
      },
    });
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setNeedsForce(false);
          setError(null);
        }
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {needsForce ? `${pool.name} requires teardown or unbinding` : `Delete ${pool.name}?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {needsForce
              ? "Force delete only unbinds agents after every runtime is offline. Scale to zero or disable the pool and wait before deleting."
              : "Deleting requires every runtime to be offline. Disable the pool and wait for teardown. Bound agents require a forced delete."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error ? (
          <AlertCallout tone="error" icon={AlertCircle}>
            {error}
          </AlertCallout>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={remove.isPending}
            onClick={(event) => {
              // Keep the dialog open until the server answers.
              event.preventDefault();
              confirm();
            }}
          >
            {remove.isPending ? "Deleting…" : needsForce ? "Force delete" : "Delete"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
