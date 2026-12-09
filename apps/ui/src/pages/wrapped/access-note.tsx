import { Info } from "lucide-react";
import { AlertCallout } from "@/components/ui/alert-callout";
import type { WrappedAccess } from "./types";

/** Why this caller cannot open Swarm Wrapped. Same wording as the Debug page for a role. */
export function AccessNote({
  access,
}: {
  access: Extract<WrappedAccess, "denied" | "unavailable" | "disabled">;
}) {
  return (
    <AlertCallout tone="neutral" icon={Info} role="note">
      {access === "disabled"
        ? "Swarm Wrapped is disabled on the live demo."
        : access === "denied"
          ? "Swarm Wrapped reads your year with SQL. Running SQL needs a role with full access."
          : "Swarm Wrapped reads your year with SQL, and this install cannot run read-only SQL."}
    </AlertCallout>
  );
}
