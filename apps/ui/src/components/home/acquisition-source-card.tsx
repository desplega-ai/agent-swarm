import { MessageCircleQuestion, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useSubmitAcquisitionSource } from "@/api/hooks/use-acquisition-feedback";
import { useCompanyProfile } from "@/api/hooks/use-company-profile";
import { isOnboardingFinished, useOnboarding } from "@/api/hooks/use-onboarding";
import { Button } from "@/components/ui/button";
import { type AcquisitionSource, shuffledAcquisitionSources } from "@/lib/company-profile";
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
 * team's feedback channel, and the card goes away. The X hides it in this
 * browser.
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
    try {
      await profile.save({ acquisitionSource: source }, "home_card");
      notify(source);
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
        value={saving}
        onValueChange={(source) => {
          if (!saving) void pick(source);
        }}
      />
    </HomeWidget>
  );
}
