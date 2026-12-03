import {
  AtSign,
  Ellipsis,
  Flame,
  Github,
  type LucideIcon,
  Newspaper,
  Search,
  Sparkles,
  Ticket,
  Users,
} from "lucide-react";
import { useId, useState } from "react";
import { useSubmitAcquisitionSource } from "@/api/hooks/use-acquisition-feedback";
import { useConfigs } from "@/api/hooks/use-config-api";
import { useStatus } from "@/api/hooks/use-status";
import { sendUiTelemetry } from "@/api/hooks/use-ui-telemetry";
import { SaveIndicator } from "@/components/onboarding/save-indicator";
import { useSetupSave } from "@/components/onboarding/use-setup-save";
import { SetupCard } from "@/components/shared/setup-card";
import { Input } from "@/components/ui/input";
import { SettingsRow } from "@/components/ui/settings-row";
import { AutosaveScopeContext, useAutosave, useAutosaveScope } from "@/hooks/use-autosave";
import {
  ACQUISITION_DETAIL_MAX,
  ACQUISITION_SOURCES,
  type AcquisitionSource,
  optionValue,
  SWARM_ORG_ACQUISITION_DETAIL,
  SWARM_ORG_ACQUISITION_SOURCE,
  shuffledAcquisitionSources,
} from "@/lib/company-profile";
import { cn } from "@/lib/utils";
import type { StepProps } from "../step-contract";

const TILE: Record<AcquisitionSource, { icon: LucideIcon; hint: string }> = {
  search: { icon: Search, hint: "Google, Bing, ..." },
  github: { icon: Github, hint: "A repo or a star" },
  social: { icon: AtSign, hint: "A post or a thread" },
  colleague: { icon: Users, hint: "Someone told you" },
  newsletter: { icon: Newspaper, hint: "An issue or an episode" },
  event: { icon: Ticket, hint: "A talk or a booth" },
  ai_assistant: { icon: Sparkles, hint: "ChatGPT, Claude, ..." },
  hacker_news: { icon: Flame, hint: "A post or a comment" },
  other: { icon: Ellipsis, hint: "Tell us where" },
};

/**
 * Step 3, "How did you hear about us?": one tap. A pick stores
 * `SWARM_ORG_ACQUISITION_SOURCE` at once and completes the step; with
 * "Other", the optional text stores in `SWARM_ORG_ACQUISITION_DETAIL` as it
 * is typed. Each save posts the answer to the team's feedback channel. Skip
 * stores nothing, so the Home card asks again after setup.
 */
export function StepSource({ onboarding, act, setContinueBlocker }: StepProps) {
  const scope = useAutosaveScope(setContinueBlocker);
  // The form reads the scope from context: a save in flight holds Continue and Skip.
  return (
    <AutosaveScopeContext.Provider value={scope}>
      <SourceForm onboarding={onboarding} act={act} />
    </AutosaveScopeContext.Provider>
  );
}

function SourceForm({ onboarding, act }: Pick<StepProps, "onboarding" | "act">) {
  // `/setup` renders outside the shell's status context: read and write like step 2.
  const { data: status } = useStatus({ pollIntervalMs: 0 });
  const { data: configs } = useConfigs({ scope: "global" });
  const { save } = useSetupSave();
  const stored = (key: string) => configs?.find((entry) => entry.key === key)?.value ?? "";
  const storedSource = optionValue(ACQUISITION_SOURCES, stored(SWARM_ORG_ACQUISITION_SOURCE));
  const storedDetail = stored(SWARM_ORG_ACQUISITION_DETAIL);
  const { ready, notify } = useSubmitAcquisitionSource("setup");
  const [options] = useState(shuffledAcquisitionSources);
  const [pickDraft, setPickDraft] = useState<AcquisitionSource | null>(null);
  const [detailDraft, setDetailDraft] = useState<string | null>(null);
  const pick = pickDraft ?? storedSource;
  const detail = detailDraft ?? storedDetail;
  const step = onboarding.state.steps.source;
  const name = useId();
  const detailId = useId();

  const answer = `${pick ?? ""}\n${pick === "other" ? detail.trim() : ""}`;
  const storedAnswer = `${storedSource ?? ""}\n${storedDetail}`;
  const answerSave = useAutosave({
    value: answer,
    dirty:
      (pickDraft !== null || detailDraft !== null) &&
      (answer !== storedAnswer || step.status !== "done" || step.method !== pick),
    // No save before the user ID resolves: the post needs it, and a stored answer never posts again.
    ready: pick !== null && ready,
    save: async () => {
      if (!pick) return;
      // Unread rows compare as empty, so a save would overwrite stored values.
      if (configs === undefined) throw new Error("Settings are still loading. Try again.");
      const text = pick === "other" ? detail.trim() : "";
      const entries = [
        { key: SWARM_ORG_ACQUISITION_SOURCE, value: pick },
        { key: SWARM_ORG_ACQUISITION_DETAIL, value: text },
      ].filter((entry) => entry.value !== stored(entry.key));
      await save(entries.map((entry) => ({ ...entry, isSecret: false })));
      if (pick !== storedSource) {
        // The detail is free text: it never goes to telemetry.
        sendUiTelemetry(status, {
          event: "org.profile_updated",
          properties: { fields: ["acquisition_source"], surface: "setup" },
        });
      }
      if (step.status !== "done" || step.method !== pick) {
        await act({ action: "complete", step: "source", method: pick });
      }
      notify(pick, text);
    },
  });

  return (
    <SetupCard title="Pick one" bodyClassName="flex flex-col gap-4">
      <div
        role="radiogroup"
        aria-label="How did you hear about us?"
        className="grid gap-2 sm:grid-cols-3"
      >
        {options.map((option) => {
          const { icon: Icon, hint } = TILE[option.value];
          const selected = pick === option.value;
          return (
            <label
              key={option.value}
              className={cn(
                "flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 transition-[background-color,border-color] duration-150 ease-snappy has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/60 has-[:disabled]:cursor-wait has-[:disabled]:opacity-60",
                selected
                  ? "border-primary/60 bg-primary/10"
                  : "border-border hover:border-primary/40 hover:bg-muted/60",
              )}
            >
              <input
                type="radio"
                name={name}
                value={option.value}
                checked={selected}
                // A pick before the user ID resolves would store with no post.
                disabled={!ready}
                onChange={() => {
                  setPickDraft(option.value);
                  answerSave.commit();
                }}
                className="sr-only"
              />
              <span
                aria-hidden
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-md border",
                  selected ? "border-primary/60 text-primary" : "text-muted-foreground",
                )}
              >
                <Icon className="size-4" />
              </span>
              <span className="flex min-w-0 flex-col">
                <span className={cn("text-sm", selected && "font-medium")}>{option.label}</span>
                <span className="truncate text-xs text-muted-foreground">{hint}</span>
              </span>
            </label>
          );
        })}
      </div>
      {pick === "other" ? (
        <SettingsRow
          label={
            <>
              Where? (optional)
              <SaveIndicator phase={answerSave.phase} error={answerSave.error} />
            </>
          }
          htmlFor={detailId}
        >
          <Input
            id={detailId}
            value={detail}
            maxLength={ACQUISITION_DETAIL_MAX}
            placeholder="A friend's Discord server"
            // An edit before the user ID resolves would store with no post.
            disabled={!ready}
            onChange={(event) => setDetailDraft(event.target.value)}
            onBlur={answerSave.commit}
          />
        </SettingsRow>
      ) : null}
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        Your answer goes to the Agent Swarm team. Telemetry gets only the category.
        {pick === "other" ? null : (
          <SaveIndicator phase={answerSave.phase} error={answerSave.error} />
        )}
      </p>
    </SetupCard>
  );
}
