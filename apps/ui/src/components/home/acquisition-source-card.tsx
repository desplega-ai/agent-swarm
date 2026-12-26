import { MessageCircleQuestion, X } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { useSubmitAcquisitionSource } from "@/api/hooks/use-acquisition-feedback";
import { useCompanyProfile } from "@/api/hooks/use-company-profile";
import { isOnboardingFinished, useOnboarding } from "@/api/hooks/use-onboarding";
import { AiAssistantFields } from "@/components/home/ai-assistant-fields";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingsRow } from "@/components/ui/settings-row";
import {
  ACQUISITION_DETAIL_MAX,
  type AcquisitionSource,
  type AiAssistant,
  shuffledAcquisitionSources,
} from "@/lib/company-profile";
import { useCan } from "@/lib/use-can";
import { OptionChips } from "@/pages/setup/steps/name/option-chips";
import { HomeWidget } from "./home-widget";

const DISMISS_KEY = "agent-swarm:home:acquisition-card-dismissed";

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Home, after setup: "How did you hear about Agent Swarm?" for admins whose
 * swarm has no `SWARM_ORG_ACQUISITION_SOURCE` yet (setup skipped the
 * question, or the swarm predates it). A pick stores it, posts it to the
 * team's feedback channel, and the card goes away. "Other" first opens the
 * setup step's optional "Where?" box, and "An AI assistant" its "Which one?"
 * chips and optional "What did you ask?" box; Send stores and posts them with it.
 * The X hides it in this browser.
 */
export function AcquisitionSourceCard() {
  return useCan("config.write.any") ? <AdminAcquisitionSourceCard /> : null;
}

function AdminAcquisitionSourceCard() {
  const { data: onboarding } = useOnboarding();
  const profile = useCompanyProfile();
  const { ready, notify } = useSubmitAcquisitionSource("home_card");
  const [dismissed, setDismissed] = useState(readDismissed);
  const [saving, setSaving] = useState<AcquisitionSource | null>(null);
  const [options] = useState(shuffledAcquisitionSources);
  // The pick that waits for Send: "other" or "ai_assistant".
  const [open, setOpen] = useState<AcquisitionSource | null>(null);
  const [detail, setDetail] = useState("");
  const [assistant, setAssistant] = useState<AiAssistant | null>(null);
  const detailId = useId();

  if (
    dismissed ||
    !onboarding ||
    !isOnboardingFinished(onboarding.state) ||
    !profile.loaded ||
    profile.acquisitionSource ||
    // A pick before the user ID resolves would store with no post.
    !ready
  ) {
    return null;
  }

  function dismiss() {
    setDismissed(true);
    try {
      window.localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      /* best-effort: it hides for this page view */
    }
  }

  async function pick(source: AcquisitionSource) {
    setSaving(source);
    const text = source === open ? detail.trim() : "";
    const which = source === "ai_assistant" ? assistant : null;
    try {
      await profile.save(
        { acquisitionSource: source, acquisitionDetail: text, acquisitionAssistant: which },
        "home_card",
      );
      notify(source, text, which);
      toast.success("Thanks!");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save your answer.");
    } finally {
      setSaving(null);
    }
  }

  return (
    <HomeWidget
      title="One quick question"
      icon={<MessageCircleQuestion aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
      action={
        <Button variant="ghost" size="icon-sm" aria-label="Don't ask again" onClick={dismiss}>
          <X />
        </Button>
      }
      // AiAssistantFields carries its own note (AI_PROMPT_NOTE).
      footer={open === "ai_assistant" ? undefined : "Your answer goes to the Agent Swarm team."}
      bodyClassName="flex flex-col gap-3 px-4 py-3"
    >
      <p className="text-sm">How did you hear about Agent Swarm?</p>
      <OptionChips
        aria-label="How did you hear about Agent Swarm?"
        options={options}
        value={saving ?? open}
        onValueChange={(source) => {
          if (saving) return;
          if (source === "other" || source === "ai_assistant") {
            // The text box is per answer: a switch starts it empty.
            if (source !== open) setDetail("");
            setOpen(source);
          } else {
            setOpen(null);
            void pick(source);
          }
        }}
      />
      {open === "other" ? (
        <form
          className="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!saving) void pick("other");
          }}
        >
          <SettingsRow label="Where? (optional)" htmlFor={detailId} className="flex-1">
            <Input
              id={detailId}
              value={detail}
              maxLength={ACQUISITION_DETAIL_MAX}
              placeholder="A friend's Discord server"
              disabled={saving !== null}
              onChange={(event) => setDetail(event.target.value)}
            />
          </SettingsRow>
          <Button type="submit" variant="outline" disabled={saving !== null}>
            Send
          </Button>
        </form>
      ) : open === "ai_assistant" ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!saving) void pick("ai_assistant");
          }}
        >
          <AiAssistantFields
            assistant={assistant}
            onAssistantChange={setAssistant}
            prompt={detail}
            onPromptChange={setDetail}
            disabled={saving !== null}
          />
          <Button type="submit" variant="outline" className="self-end" disabled={saving !== null}>
            Send
          </Button>
        </form>
      ) : null}
    </HomeWidget>
  );
}
