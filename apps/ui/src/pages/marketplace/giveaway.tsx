import { Check, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { type Signup, SignupDialog, useSignupsDone } from "./signup";

/** The Giveaway runs up to and including January 7, 2027, in the time of the browser. */
export const GIVEAWAY_END = new Date(2027, 0, 8).getTime();

/** The red of the Santa hats in the image, a little darker so that white text reads well on it. */
export const SANTA_RED = "linear-gradient(100deg, oklch(0.4 0.16 26), oklch(0.5 0.2 27))";

const SIGNUP: Signup = {
  key: "giveaway_updates",
  note: "Giveaway updates",
  title: "Get updates after January 7",
  description: "We email you about new extensions and updates.",
  action: "Keep me posted",
};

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
  const done = useSignupsDone().has(SIGNUP.key);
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
      <SignupDialog
        signup={signupOpen && !done ? SIGNUP : null}
        onClose={() => onSignupOpenChange(false)}
      />
    </div>
  );
}
