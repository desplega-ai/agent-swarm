import { useEffect } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { useOnboardingOwnsFirstRun } from "@/api/hooks/use-onboarding";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useDismissibleCard } from "@/hooks/use-dismissible-card";
import { isAgentPreview } from "@/lib/deployment-config";
import {
  isWrappedSeason,
  useSwarmOldEnough,
  useWrappedAccess,
  wrappedYear,
} from "@/pages/wrapped/data/access";

/** The page settles first: a dialog that opens on load gets its turn. */
const SETTLE_MS = 1200;
/** While another dialog is open, look again this often. */
const RETRY_MS = 1000;
/** Any open dialog, menu or popover owns the screen. */
const OPEN_DIALOG = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/**
 * Opens Swarm Wrapped by itself the first time a person enters the dashboard
 * in its season: once per person, per year, per browser. Any open (also from
 * the header button) counts, so closing it never brings it back.
 */
export function WrappedAutoOpen() {
  const now = new Date();
  const year = wrappedYear(now);
  // An agent preview load skips it, like the other popups that open on their own.
  const inSeason = isWrappedSeason(now) && !isAgentPreview;
  const access = useWrappedAccess(inSeason);
  const oldEnough = useSwarmOldEnough(access === "allowed");
  const { pathname } = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { state, userId } = useCurrentUser();
  const onboarding = useOnboardingOwnsFirstRun({ whileMinimized: false });
  // The viewer hid the header button: they said no to Wrapped.
  const buttonHidden = useDismissibleCard(`header-wrapped:${year}`).dismissed;
  const opened = useDismissibleCard(`wrapped-auto-open:${year}:${userId ?? ""}`);
  const open = searchParams.has("wrapped");

  const ready =
    inSeason &&
    access === "allowed" &&
    state === "ready" &&
    !!userId &&
    !onboarding &&
    !buttonHidden &&
    !opened.dismissed &&
    !pathname.startsWith("/setup");

  // Wrapped is open already (the header button, a shared link): that is the first time,
  // even on a fresh swarm, so day seven does not open it again.
  const markOpened = opened.dismiss;
  useEffect(() => {
    if (ready && open) markOpened();
  }, [ready, open, markOpened]);

  useEffect(() => {
    // A fresh swarm has nothing to review yet: no automatic open.
    if (!ready || !oldEnough || open) return;
    let timer = 0;
    const attempt = () => {
      if (document.querySelector(OPEN_DIALOG)) {
        timer = window.setTimeout(attempt, RETRY_MS);
        return;
      }
      markOpened();
      // Same as the header button: the overlay host reads `?wrapped=<year>`.
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("wrapped", String(year));
          return next;
        },
        { replace: true },
      );
    };
    timer = window.setTimeout(attempt, SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [ready, oldEnough, open, markOpened, setSearchParams, year]);

  return null;
}
