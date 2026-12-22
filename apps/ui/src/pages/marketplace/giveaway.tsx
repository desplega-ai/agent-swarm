import { Check, Mail } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useInboxState, useUpdateInboxItem } from "@/api/hooks/use-inbox-state";
import { useNotificationEvents } from "@/api/hooks/use-notification-events";
import {
  ResponsiveOverlay,
  ResponsiveOverlayContent,
} from "@/components/shared/responsive-overlay";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCurrentUser } from "@/contexts/current-user-context";
import { domainOf } from "@/lib/company-profile";

/** The Giveaway runs up to and including January 7, 2027, in the time of the browser. */
export const GIVEAWAY_END = new Date(2027, 0, 8).getTime();

/** The red of the Santa hats in the image, a little darker so that white text reads well on it. */
export const SANTA_RED = "linear-gradient(100deg, oklch(0.4 0.16 26), oklch(0.5 0.2 27))";

/** The inbox row that remembers who asked, and the key that our team sees with the email. */
const SIGNUP_KEY = "giveaway_updates";

/** Sends the email to Desplega the way the Slack Connect invite does, once per person. */
function useGiveawaySignup() {
  const { userId } = useCurrentUser();
  const inbox = useInboxState({ userId, itemType: "notification" });
  const updateInboxItem = useUpdateInboxItem();
  const { notifyUs, trackEvent } = useNotificationEvents();
  const done = Boolean(
    inbox.data?.some((row) => row.itemId === SIGNUP_KEY && row.status === "done"),
  );

  async function signUp(email: string) {
    await notifyUs(SIGNUP_KEY, "wants updates after the Giveaway", email);
    // Telemetry gets the domain only, never the address.
    trackEvent(SIGNUP_KEY, "submit", { email_domain: domainOf(email) ?? undefined });
    if (userId) {
      updateInboxItem.mutate({
        userId,
        itemType: "notification",
        itemId: SIGNUP_KEY,
        status: "done",
      });
    }
  }

  return { done, signUp };
}

function SignupForm({ signUp }: { signUp: (email: string) => Promise<void> }) {
  const { user } = useCurrentUser();
  const [email, setEmail] = useState(user?.email ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      await signUp(email.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : "The request failed. Try again.");
      setSending(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <DialogHeader className="text-left">
        <DialogTitle>Get updates after January 7</DialogTitle>
        <DialogDescription>
          We email you about new extensions and updates. Your email and the name of your swarm go to
          Desplega Labs.
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="giveaway-email">Email</Label>
        <Input
          id="giveaway-email"
          type="email"
          required
          autoComplete="email"
          placeholder="you@company.com"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
      </div>
      {error ? <AlertCallout tone="error">{error}</AlertCallout> : null}
      <Button type="submit" disabled={sending} className="self-end">
        {sending ? "Sending" : "Keep me posted"}
      </Button>
    </form>
  );
}

/**
 * The Giveaway slide: the image fades into the red under the text. On a wide banner the image
 * keeps its size on the right, so that the sign and the people stay whole. The heights are those
 * of an extension slide, so that the page below does not move.
 */
export function GiveawaySlide({
  signupOpen,
  onSignupOpenChange,
}: {
  signupOpen: boolean;
  onSignupOpenChange: (open: boolean) => void;
}) {
  const { done, signUp } = useGiveawaySignup();
  return (
    <div className="flex min-h-[26.3125rem] flex-1 flex-col justify-end gap-2 p-5 pb-3 md:min-h-0 md:justify-center md:px-8">
      <img
        src="/marketplace/giveaway-2026.webp"
        alt=""
        className="absolute inset-y-0 right-0 size-full object-cover object-[94%_0%] max-md:mask-b-from-38% max-md:mask-b-to-65% md:object-[50%_10%] md:mask-l-from-35% md:mask-l-to-70% lg:max-w-4xl lg:mask-l-from-45% lg:mask-l-to-95%"
      />
      <span className="relative font-mono text-[10px] font-bold uppercase tracking-[0.08em] opacity-85">
        Until January 7
      </span>
      <h2 className="relative max-w-56 text-2xl font-semibold leading-8 lg:max-w-none">
        The Agent Swarm Giveaway
      </h2>
      <p className="relative max-w-xs text-sm leading-6 opacity-95 md:max-w-56 lg:max-w-xs">
        Free extensions for your swarm, from the team that builds it.
      </p>
      {done ? (
        <p className="relative mt-1 flex h-9 items-center gap-2 text-sm font-medium">
          <Check aria-hidden="true" className="size-4" />
          We keep you posted
        </p>
      ) : (
        <Button
          type="button"
          className="relative mt-1 self-start bg-white text-black hover:bg-white/90"
          onClick={() => onSignupOpenChange(true)}
        >
          <Mail />
          Keep me posted
        </Button>
      )}
      <ResponsiveOverlay
        desktop="dialog"
        open={signupOpen && !done}
        onOpenChange={onSignupOpenChange}
      >
        <ResponsiveOverlayContent className="sm:max-w-md">
          <SignupForm
            signUp={async (email) => {
              await signUp(email);
              onSignupOpenChange(false);
            }}
          />
        </ResponsiveOverlayContent>
      </ResponsiveOverlay>
    </div>
  );
}
