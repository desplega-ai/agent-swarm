import type { ReasoningEffortLevel } from "@desplega/model-catalog";
import { AlertCircle, Plus, X } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { ModelsApiError } from "@/api/client";
import { useCreateModelProfile, useUpdateModelProfile } from "@/api/hooks/use-model-profiles";
import { useModelsCatalog } from "@/api/hooks/use-models-catalog";
import type { ModelProfile, ProviderName } from "@/api/types";
import { HarnessIcon } from "@/components/shared/harness-icon";
import { ModelCombobox } from "@/components/shared/model-combobox";
import { REASONING_EFFORT_LABEL } from "@/components/shared/reasoning-effort-icon";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Badge } from "@/components/ui/badge";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SettingsRow } from "@/components/ui/settings-row";
import {
  effortAfterChange,
  effortLevelsFor,
  findModelOption,
  HARNESS_LABEL,
  type LocalHarnessProvider,
  modelGroupsForHarness,
} from "@/lib/agent-runtime-models";
import {
  formFromProfile,
  PROFILE_HARNESSES,
  PROFILE_NAME_PATTERN,
  type ProfileForm,
  profileCreateBody,
  profileUpdateBody,
} from "@/lib/model-profile-form";
import { errorProps, FieldError } from "../runtime-pool-fields";

const AUTO_EFFORT = "__auto__";

/** Create or edit one model profile. Name and harness are fixed after create. */
export function ProfileDialog({
  profile,
  profiles,
  onOpenChange,
  onForbidden,
}: {
  /** Null to create. */
  profile: ModelProfile | null;
  /** Every profile, for the fallback picker. */
  profiles: ModelProfile[];
  onOpenChange: (open: boolean) => void;
  /** A 403: the dashboard key may not write profiles. */
  onForbidden: () => void;
}) {
  const create = useCreateModelProfile();
  const update = useUpdateModelProfile();
  const liveCatalog = useModelsCatalog().data?.providers ?? null;
  const [form, setForm] = useState<ProfileForm>(() => formFromProfile(profile));
  const [showErrors, setShowErrors] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<ProfileForm>) => setForm((current) => ({ ...current, ...patch }));

  // Catalog-only: the server checks the model against its own catalog.
  const groups = useMemo(
    () =>
      modelGroupsForHarness(
        form.harness as LocalHarnessProvider,
        undefined,
        undefined,
        null,
        liveCatalog,
      )
        .filter((group) => group.models.length > 0)
        .map((group) => ({ ...group, enabled: true, disabledReason: undefined })),
    [form.harness, liveCatalog],
  );
  const effortLevels = effortLevelsFor(form.harness, form.model, liveCatalog);
  const fallbackOptions = profiles.filter(
    (candidate) =>
      candidate.harness === form.harness &&
      candidate.name !== form.name.trim() &&
      !form.fallbacks.includes(candidate.name),
  );

  const trimmedName = form.name.trim();
  const nameError = profile
    ? null
    : !trimmedName
      ? "Enter a name."
      : !PROFILE_NAME_PATTERN.test(trimmedName)
        ? "Use lowercase letters, digits, '.', '_' or '-' (100 at most)."
        : null;
  const modelError = form.model.trim() ? null : "Pick a model.";
  const shown = (message: string | null) => (showErrors ? (message ?? undefined) : undefined);
  const pending = create.isPending || update.isPending;

  function changeModel(model: string) {
    set({
      model,
      customModel: Boolean(model) && !findModelOption(model, groups),
      effort: effortAfterChange(form.effort, form.harness, model, liveCatalog),
    });
  }

  function submit() {
    setShowErrors(true);
    setError(null);
    if (nameError || modelError) return;
    const done = {
      onSuccess: (saved: ModelProfile) => {
        toast.success(`${profile ? "Saved" : "Created"} ${saved.name}`);
        onOpenChange(false);
      },
      onError: (err: Error) => {
        // A 403 closes this dialog (the page turns read-only), so the reason goes to a toast.
        if (err instanceof ModelsApiError && err.status === 403) {
          toast.error(err.message);
          onForbidden();
          return;
        }
        setError(err.message);
      },
    };
    if (profile) {
      const body = profileUpdateBody(profile, form);
      if (Object.keys(body).length === 0) {
        onOpenChange(false);
        return;
      }
      update.mutate({ name: profile.name, input: body }, done);
    } else {
      create.mutate(profileCreateBody(form), done);
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{profile ? `Edit ${profile.name}` : "New model profile"}</DialogTitle>
          <DialogDescription>
            A profile names a harness, a model and an effort. Changes apply to tasks claimed after
            the save.
          </DialogDescription>
        </DialogHeader>
        <form
          className="max-h-[65vh] space-y-4 overflow-y-auto pr-1"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <SettingsRow
              label="Name"
              htmlFor="profile-name"
              required={!profile}
              helper={profile ? "Fixed after create." : undefined}
            >
              <Input
                id="profile-name"
                value={form.name}
                onChange={(event) => set({ name: event.target.value })}
                disabled={Boolean(profile)}
                autoFocus={!profile}
                {...errorProps("profile-name", shown(nameError))}
              />
              <FieldError fieldId="profile-name" message={shown(nameError)} />
            </SettingsRow>
            <SettingsRow
              label="Harness"
              htmlFor="profile-harness"
              helper={profile ? "Fixed after create." : undefined}
            >
              <Select
                value={form.harness}
                onValueChange={(value) =>
                  set({
                    harness: value as ProviderName,
                    model: "",
                    customModel: false,
                    effort: "",
                    fallbacks: [],
                  })
                }
                disabled={Boolean(profile)}
              >
                <SelectTrigger id="profile-harness" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PROFILE_HARNESSES.map((harness) => (
                    <SelectItem key={harness} value={harness}>
                      <HarnessIcon harness={harness} className="size-3.5" />
                      <span>{HARNESS_LABEL[harness]}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingsRow>
          </div>
          <SettingsRow
            label="Model"
            htmlFor="profile-model"
            required
            helper={
              form.customModel
                ? "Not in the catalog: saved as a custom model id."
                : "Type an id to use a model the catalog does not list."
            }
          >
            <ModelCombobox
              id="profile-model"
              value={form.model}
              onChange={changeModel}
              groups={groups}
              selected={findModelOption(form.model, groups)}
              creatable
            />
            <FieldError fieldId="profile-model" message={shown(modelError)} />
          </SettingsRow>
          <SettingsRow
            label="Reasoning effort"
            htmlFor="profile-effort"
            helper={
              effortLevels.length === 0 ? "No effort applies to this model." : "Auto: no override."
            }
          >
            <Select
              value={form.effort || AUTO_EFFORT}
              onValueChange={(value) =>
                set({ effort: value === AUTO_EFFORT ? "" : (value as ReasoningEffortLevel) })
              }
              disabled={effortLevels.length === 0 && !form.effort}
            >
              <SelectTrigger id="profile-effort" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={AUTO_EFFORT}>Auto</SelectItem>
                {effortLevels.map((level) => (
                  <SelectItem key={level} value={level}>
                    {REASONING_EFFORT_LABEL[level]}
                  </SelectItem>
                ))}
                {form.effort && !effortLevels.includes(form.effort) ? (
                  <SelectItem value={form.effort}>{REASONING_EFFORT_LABEL[form.effort]}</SelectItem>
                ) : null}
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsRow label="Description" htmlFor="profile-description">
            <Input
              id="profile-description"
              value={form.description}
              maxLength={500}
              onChange={(event) => set({ description: event.target.value })}
            />
          </SettingsRow>
          <SettingsRow
            label="Fallbacks"
            helper="Profiles on the same harness a task hops to, in order, when a provider error ends it."
          >
            {form.fallbacks.length > 0 ? (
              <ol className="divide-y divide-border-subtle rounded-md border border-border">
                {form.fallbacks.map((name, index) => (
                  <li key={name} className="flex items-center gap-2 px-3 py-1.5">
                    <span className="w-4 text-xs text-muted-foreground tabular-nums">
                      {index + 1}
                    </span>
                    <span className="flex-1 font-mono text-xs">{name}</span>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7"
                      aria-label={`Remove fallback ${name}`}
                      onClick={() =>
                        set({ fallbacks: form.fallbacks.filter((candidate) => candidate !== name) })
                      }
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </li>
                ))}
              </ol>
            ) : null}
            {fallbackOptions.length > 0 ? (
              <Select
                value=""
                onValueChange={(value) => set({ fallbacks: [...form.fallbacks, value] })}
              >
                <SelectTrigger className="w-full" aria-label="Add fallback">
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <Plus className="h-4 w-4" />
                    Add fallback
                  </span>
                </SelectTrigger>
                {/* Popper: item-aligned has no selected item to align to and opens off screen. */}
                <SelectContent position="popper">
                  {fallbackOptions.map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.name}>
                      {candidate.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : form.fallbacks.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No other profile runs on this harness.
              </p>
            ) : null}
          </SettingsRow>
          {profile?.credentials ? (
            <SettingsRow
              label="Credential allowlist"
              helper="Pooled keys this profile may use, by key suffix. Edit it through the API."
            >
              <ul className="space-y-1">
                {Object.entries(profile.credentials).map(([key, suffixes]) => (
                  <li key={key} className="flex flex-wrap items-center gap-1">
                    <span className="font-mono text-xs">{key}</span>
                    {suffixes.map((suffix) => (
                      <Badge
                        key={suffix}
                        variant="outline"
                        size="tag"
                        className="font-mono normal-case"
                      >
                        …{suffix}
                      </Badge>
                    ))}
                  </li>
                ))}
              </ul>
            </SettingsRow>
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
            <Button type="submit" disabled={pending}>
              {pending ? "Saving…" : profile ? "Save" : "Create profile"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
