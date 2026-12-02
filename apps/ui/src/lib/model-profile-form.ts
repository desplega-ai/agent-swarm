import type { ReasoningEffortLevel } from "@desplega/model-catalog";
import type {
  ModelProfile,
  ModelProfileCreateInput,
  ModelProfileUpdateInput,
  ProviderName,
} from "@/api/types";
import { harnessSupportsModelSelection, LOCAL_HARNESSES } from "./agent-runtime-models";

/** Harnesses a profile can run on: every local harness that picks a model. */
export const PROFILE_HARNESSES = LOCAL_HARNESSES.filter(harnessSupportsModelSelection);

export const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;

export interface ProfileForm {
  name: string;
  harness: ProviderName;
  model: string;
  effort: ReasoningEffortLevel | "";
  /** True when the model is not in the picker's catalog (a gateway id, a fresh launch). */
  customModel: boolean;
  description: string;
  fallbacks: string[];
}

export function formFromProfile(profile: ModelProfile | null): ProfileForm {
  return {
    name: profile?.name ?? "",
    harness: profile?.harness ?? "claude",
    model: profile?.model ?? "",
    effort: profile?.effort ?? "",
    customModel: false,
    description: profile?.description ?? "",
    fallbacks: profile?.fallbacks ?? [],
  };
}

export function profileCreateBody(form: ProfileForm): ModelProfileCreateInput {
  const description = form.description.trim();
  return {
    name: form.name.trim(),
    harness: form.harness,
    model: form.model.trim(),
    effort: form.effort || null,
    allowCustomModel: form.customModel,
    ...(description ? { description } : {}),
    ...(form.fallbacks.length > 0 ? { fallbacks: form.fallbacks } : {}),
  };
}

/**
 * The PATCH for an edit: only the fields that changed, so a save never touches
 * the credential allowlist (read-only here) or flips a seed's custom-model flag
 * the operator did not change.
 */
export function profileUpdateBody(
  profile: ModelProfile,
  form: ProfileForm,
): ModelProfileUpdateInput {
  const body: ModelProfileUpdateInput = {};
  const model = form.model.trim();
  if (model !== profile.model) body.model = model;
  // A model outside the catalog needs the flag; an existing flag stays.
  const allowCustomModel = profile.allowCustomModel || form.customModel;
  if (allowCustomModel !== profile.allowCustomModel) body.allowCustomModel = allowCustomModel;
  const effort = form.effort || null;
  if (effort !== profile.effort) body.effort = effort;
  // Compare normalized text: a stored "" or "  x " the form left alone is no change.
  const description = form.description.trim() || null;
  if (description !== ((profile.description ?? "").trim() || null)) body.description = description;
  const fallbacks = profile.fallbacks ?? [];
  if (form.fallbacks.join("\n") !== fallbacks.join("\n")) body.fallbacks = form.fallbacks;
  return body;
}
