import { useQueryClient } from "@tanstack/react-query";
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
import { useId, useRef, useState } from "react";
import { useSubmitAcquisitionSource } from "@/api/hooks/use-acquisition-feedback";
import { configsQueryKey, useConfigs } from "@/api/hooks/use-config-api";
import { useStatus } from "@/api/hooks/use-status";
import { sendUiTelemetry } from "@/api/hooks/use-ui-telemetry";
import type { SwarmConfigsResponse } from "@/api/types";
import { AiAssistantFields } from "@/components/home/ai-assistant-fields";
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
  AI_ASSISTANTS,
  type AiAssistant,
  optionValue,
  type StoredAiAssistant,
  SWARM_ORG_ACQUISITION_ASSISTANT,
  SWARM_ORG_ACQUISITION_DETAIL,
  SWARM_ORG_ACQUISITION_SOURCE,
  shuffledAcquisitionSources,
  storedAiAssistant,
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
 * "Other" or "An AI assistant", the optional text stores in
 * `SWARM_ORG_ACQUISITION_DETAIL` as it is typed, and the assistant in
 * `SWARM_ORG_ACQUISITION_ASSISTANT`. Each save posts the answer to the team's feedback channel. Skip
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
  const queryClient = useQueryClient();
  const { save } = useSetupSave();
  const stored = (key: string) => configs?.find((entry) => entry.key === key)?.value ?? "";
  const storedSource = optionValue(ACQUISITION_SOURCES, stored(SWARM_ORG_ACQUISITION_SOURCE));
  const storedDetail = stored(SWARM_ORG_ACQUISITION_DETAIL);
  const rawAssistant = storedAiAssistant(stored(SWARM_ORG_ACQUISITION_ASSISTANT));
  // A legacy assistant (Cursor, Copilot) shows as "Other", but only the chips read
  // this: a save keeps the stored ID until the person picks an assistant.
  const storedAssistant: AiAssistant | null =
    optionValue(AI_ASSISTANTS, rawAssistant) ?? (rawAssistant ? "other" : null);
  const { ready, notify } = useSubmitAcquisitionSource("setup");
  const [options] = useState(shuffledAcquisitionSources);
  const [pickDraft, setPickDraft] = useState<AcquisitionSource | null>(null);
  const [detailDraft, setDetailDraft] = useState<string | null>(null);
  // "" = cleared by a source switch, null = untouched (the stored value stands).
  const [assistantDraft, setAssistantDraft] = useState<AiAssistant | "" | null>(null);
  // The step method the last save completed with: a queued save must not read a stale `step`.
  const completedMethod = useRef<AcquisitionSource | null>(null);
  // What this form's saves stored, by key; null after a failed save, when what stored is unknown.
  const written = useRef<Map<string, string> | null>(new Map());
  const pick = pickDraft ?? storedSource;
  const detail = detailDraft ?? storedDetail;
  const assistant = assistantDraft === null ? storedAssistant : assistantDraft || null;
  const hasText = pick === "other" || pick === "ai_assistant";
  const step = onboarding.state.steps.source;
  const name = useId();
  const detailId = useId();

  const answerAssistant: StoredAiAssistant | "" =
    pick === "ai_assistant" ? (assistantDraft ?? rawAssistant ?? "") : "";
  const answer = `${pick ?? ""}\n${hasText ? detail.trim() : ""}\n${answerAssistant}`;
  const storedAnswer = `${storedSource ?? ""}\n${storedDetail}\n${rawAssistant ?? ""}`;
  const answerSave = useAutosave({
    value: answer,
    dirty:
      (pickDraft !== null || detailDraft !== null || assistantDraft !== null) &&
      (answer !== storedAnswer || step.status !== "done" || step.method !== pick),
    // No save before the user ID resolves: the post needs it, and a stored answer never posts again.
    ready: pick !== null && ready,
    save: async () => {
      if (!pick) return;
      // Unread rows compare as empty, so a save would overwrite stored values.
      if (configs === undefined) throw new Error("Settings are still loading. Try again.");
      // A queued save runs after the save before it, so compare with what that save
      // wrote, then with the cache now, not with the rows of the render that queued it:
      // those miss the earlier save. The cache alone is not enough: its refetch can
      // fail and leave the old rows, and an unchanged-looking key would keep its value.
      const fresh =
        queryClient.getQueryData<SwarmConfigsResponse>(configsQueryKey({ scope: "global" }))
          ?.configs ?? configs;
      const known = written.current;
      const current = (key: string) =>
        known?.get(key) ?? fresh.find((entry) => entry.key === key)?.value ?? "";
      const text = hasText ? detail.trim() : "";
      const entries = [
        { key: SWARM_ORG_ACQUISITION_SOURCE, value: pick },
        { key: SWARM_ORG_ACQUISITION_DETAIL, value: text },
        { key: SWARM_ORG_ACQUISITION_ASSISTANT, value: answerAssistant },
      ].filter((entry) => known === null || entry.value !== current(entry.key));
      const sourceChanged = pick !== current(SWARM_ORG_ACQUISITION_SOURCE);
      try {
        await save(entries.map((entry) => ({ ...entry, isSecret: false })));
      } catch (err) {
        // Some keys may have stored: the next save writes all three.
        written.current = null;
        throw err;
      }
      written.current = new Map([
        ...(known ?? []),
        ...entries.map((entry) => [entry.key, entry.value] as const),
      ]);
      if (sourceChanged) {
        // The detail is free text: it never goes to telemetry.
        sendUiTelemetry(status, {
          event: "org.profile_updated",
          properties: { fields: ["acquisition_source"], surface: "setup" },
        });
      }
      const method = completedMethod.current ?? (step.status === "done" ? step.method : null);
      if (method !== pick) {
        await act({ action: "complete", step: "source", method: pick });
        completedMethod.current = pick;
      }
      notify(pick, text, answerAssistant || null);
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
                  // The follow-ups are per answer: a switch starts them empty.
                  if (option.value !== pick) {
                    setDetailDraft("");
                    setAssistantDraft("");
                  }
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
      ) : pick === "ai_assistant" ? (
        <AiAssistantFields
          assistant={assistant}
          onAssistantChange={(value) => {
            setAssistantDraft(value);
            answerSave.commit();
          }}
          prompt={detail}
          onPromptChange={setDetailDraft}
          onPromptBlur={answerSave.commit}
          // An edit before the user ID resolves would store with no post.
          disabled={!ready}
          status={<SaveIndicator phase={answerSave.phase} error={answerSave.error} />}
        />
      ) : null}
      {/* AiAssistantFields carries its own note (AI_PROMPT_NOTE) and save indicator. */}
      {pick === "ai_assistant" ? null : (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          Your answer goes to the Agent Swarm team. Telemetry gets only the category.
          {hasText ? null : <SaveIndicator phase={answerSave.phase} error={answerSave.error} />}
        </p>
      )}
    </SetupCard>
  );
}
