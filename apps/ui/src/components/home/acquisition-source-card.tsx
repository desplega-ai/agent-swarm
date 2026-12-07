import { MessageCircleQuestion, X } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { useSubmitAcquisitionSource } from "@/api/hooks/use-acquisition-feedback";
import { useCompanyProfile } from "@/api/hooks/use-company-profile";
import { isOnboardingFinished, useOnboarding } from "@/api/hooks/use-onboarding";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingsRow } from "@/components/ui/settings-row";
import {
  ACQUISITION_DETAIL_MAX,
  type AcquisitionSource,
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
 * setup step's optional "Where?" box; Send stores and posts the text with it.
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
  const [other, setOther] = useState(false);
  const [detail, setDetail] = useState("");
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
    const text = source === "other" ? detail.trim() : "";
    try {
      await profile.save({ acquisitionSource: source, acquisitionDetail: text }, "home_card");
      notify(source, text);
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
      icon={<MessageCircleQuestion aria-hidden className="size-4 text-primary" />}
      action={
        <Button variant="ghost" size="icon-sm" aria-label="Don't ask again" onClick={dismiss}>
          <X />
        </Button>
      }
      footer="One tap. Your answer goes to the Agent Swarm team."
      bodyClassName="flex flex-col gap-3 px-4 py-3"
    >
      <p className="text-sm">How did you hear about Agent Swarm?</p>
      <OptionChips
        aria-label="How did you hear about Agent Swarm?"
        options={options}
        value={saving ?? (other ? "other" : null)}
        onValueChange={(source) => {
          if (saving) return;
          setOther(source === "other");
          if (source !== "other") void pick(source);
        }}
      />
      {other ? (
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
          <Button type="submit" disabled={saving !== null}>
            Send
          </Button>
        </form>
      ) : null}
    </HomeWidget>
  );
}
