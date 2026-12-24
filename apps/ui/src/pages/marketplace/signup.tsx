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

/** One thing that a person can ask an email about. */
export interface Signup {
  /** The inbox row that remembers who asked, and the key that our team sees with the email. */
  key: string;
  /** What our team reads next to the email. */
  note: string;
  title: string;
  description: string;
  action: string;
}

/** The keys of the signups that this person has already sent. */
export function useSignupsDone(): Set<string> {
  const { userId } = useCurrentUser();
  const inbox = useInboxState({ userId, itemType: "notification" });
  return new Set(inbox.data?.filter((row) => row.status === "done").map((row) => row.itemId));
}

function SignupForm({ signup, onDone }: { signup: Signup; onDone: () => void }) {
  const { user, userId } = useCurrentUser();
  const updateInboxItem = useUpdateInboxItem();
  const { notifyUs, trackEvent } = useNotificationEvents();
  const [email, setEmail] = useState(user?.email ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** The email goes to Desplega the way the Slack Connect invite does. */
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending) return;
    setSending(true);
    setError(null);
    const value = email.trim();
    try {
      await notifyUs(signup.key, signup.note, value);
    } catch {
      setError("Your email was not sent. Check the connection of this swarm, then try again.");
      setSending(false);
      return;
    }
    // Telemetry gets the domain only, never the address.
    trackEvent(signup.key, "submit", { email_domain: domainOf(value) ?? undefined });
    if (userId) {
      updateInboxItem.mutate({
        userId,
        itemType: "notification",
        itemId: signup.key,
        status: "done",
      });
    }
    onDone();
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <DialogHeader className="text-left">
        <DialogTitle>{signup.title}</DialogTitle>
        <DialogDescription>
          {signup.description} Your email and the name of your swarm go to Desplega Labs.
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="signup-email">Email</Label>
        <Input
          id="signup-email"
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
        {sending ? "Sending" : signup.action}
      </Button>
    </form>
  );
}

/** Asks for one email. `signup` null is closed. */
export function SignupDialog({ signup, onClose }: { signup: Signup | null; onClose: () => void }) {
  return (
    <ResponsiveOverlay
      desktop="dialog"
      open={signup !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <ResponsiveOverlayContent className="sm:max-w-md">
        {signup ? <SignupForm signup={signup} onDone={onClose} /> : null}
      </ResponsiveOverlayContent>
    </ResponsiveOverlay>
  );
}
