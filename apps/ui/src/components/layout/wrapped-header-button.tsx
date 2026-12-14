import { X } from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { useDismissibleCard } from "@/hooks/use-dismissible-card";
import {
  isWrappedSeason,
  useSwarmOldEnough,
  useWrappedAccess,
  wrappedYear,
} from "@/pages/wrapped/data/access";
import { GiftIcon } from "@/pages/wrapped/gift-icon";

const preloadWrapped = () => void import("@/pages/wrapped/overlay");

/**
 * The header entry to Swarm Wrapped, shown in its season to a caller who may
 * run the SQL it reads with, once the swarm is a week old. It is the one entry in the main UI: hiding it
 * leaves Settings > Fun stuff, and a toast says so.
 */
export function WrappedHeaderButton() {
  const now = new Date();
  const year = wrappedYear(now);
  const inSeason = isWrappedSeason(now);
  const access = useWrappedAccess(inSeason);
  const oldEnough = useSwarmOldEnough(access === "allowed");
  const card = useDismissibleCard(`header-wrapped:${year}`);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  if (!inSeason || access !== "allowed" || !oldEnough || card.dismissed) return null;

  const hide = () => {
    card.dismiss();
    toast("Swarm Wrapped moved to Settings, under Fun stuff.", {
      action: { label: "Open", onClick: () => navigate("/settings/fun-stuff") },
    });
  };

  // Opens over the current page: the overlay host reads `?wrapped=<year>`.
  const open = new URLSearchParams(searchParams);
  open.set("wrapped", String(year));

  return (
    <div className="shimmer-sheen relative flex h-8 items-center overflow-hidden rounded-lg border border-primary/40 bg-primary/10 text-primary shadow-xs transition-colors hover:bg-primary/15">
      <Link
        to={{ search: open.toString() }}
        // The Wrapped code starts to load on intent, so the click waits less.
        onPointerEnter={preloadWrapped}
        onFocus={preloadWrapped}
        className="flex h-full items-center gap-1.5 rounded-l-lg pr-1.5 pl-2.5 text-xs font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset"
      >
        <GiftIcon size={14} />
        <span className="whitespace-nowrap">Wrapped {year}</span>
      </Link>
      <button
        type="button"
        onClick={hide}
        aria-label="Hide Swarm Wrapped"
        className="flex h-full items-center rounded-r-lg pr-2 pl-1 text-primary/70 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
