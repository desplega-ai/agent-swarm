import { Badge } from "@/components/ui/badge";

export const TEMPLATE_STATE_LABEL: Record<string, string> = {
  enabled: "Enabled",
  default_prompt_fallback: "Use default prompt",
  skip_event: "Skip event",
};

/** Enabled is the normal state, so only the exceptions get a badge. */
export function TemplateStateBadge({ state }: { state: string }) {
  if (state === "enabled") return null;
  return (
    <Badge variant="outline" size="tag">
      {TEMPLATE_STATE_LABEL[state] ?? state}
    </Badge>
  );
}

/** The template text is not the default text any more. */
export function CustomizedBadge() {
  return (
    <Badge variant="outline" size="tag">
      Customized
    </Badge>
  );
}

/** Variable names the preview found no value for. */
export function UnresolvedVariables({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <p className="text-xs text-status-warning-strong">
      No value for: <span className="font-mono">{names.join(", ")}</span>
    </p>
  );
}
