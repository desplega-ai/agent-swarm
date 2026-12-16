import { TerminalSquare } from "lucide-react";
import type { ReactNode } from "react";
import type { AgentProfile } from "@/api/types";
import { CollapsibleSection } from "@/components/shared/collapsible-section";
import { Badge } from "@/components/ui/badge";
import { InfoRow } from "@/components/ui/info-row";
import { cn } from "@/lib/utils";

export type AgentProfileFileField = keyof AgentProfile["files"];

/** The instruction files a profile copies into a new worker, in display order. */
export const AGENT_PROFILE_DOCUMENTS: ReadonlyArray<{
  field: Exclude<AgentProfileFileField, "setupScript">;
  label: string;
}> = [
  { field: "claudeMd", label: "CLAUDE.md" },
  { field: "soulMd", label: "SOUL.md" },
  { field: "identityMd", label: "IDENTITY.md" },
  { field: "toolsMd", label: "TOOLS.md" },
  { field: "heartbeatMd", label: "HEARTBEAT.md" },
];

/** Why a profile request failed. A refusal is not an empty list. */
export function agentProfilesErrorMessage(error: Error): string {
  return "status" in error && error.status === 403
    ? "Your role cannot view agent profiles."
    : error.message;
}

/** Available: new workers can start from this profile. */
export function AgentProfileAvailability({ available }: { available: boolean }) {
  return (
    <Badge
      variant="outline"
      size="tag"
      className={
        available
          ? "border-status-success/30 text-status-success-strong"
          : "border-status-neutral/30 text-status-neutral-strong"
      }
    >
      {available ? "Available" : "Unavailable"}
    </Badge>
  );
}

function lineCount(text: string) {
  return text ? text.split("\n").length : 0;
}

function FileBody({ text, label }: { text: string; label: string }) {
  if (!text) return <p className="text-sm text-muted-foreground">This file is empty.</p>;
  return (
    <section
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll container needs a tab stop, so keyboard users can scroll it
      tabIndex={0}
      aria-label={label}
      className="max-h-80 overflow-auto rounded-md border border-border-subtle bg-surface outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <pre className="p-3 font-mono text-xs whitespace-pre-wrap break-words">{text}</pre>
    </section>
  );
}

/**
 * The exact content of one profile revision: defaults, instruction files, and
 * the setup script in its own section. Files are inert text here. Used by the
 * Agents Profiles view and by the pool worker picker.
 */
export function AgentProfilePreview({
  profile,
  setupNote,
  className,
}: {
  profile: AgentProfile;
  /** Shown above the setup script, e.g. the opt-in switch in the worker picker. */
  setupNote?: ReactNode;
  className?: string;
}) {
  const { agentDefaults, files } = profile;
  return (
    <div className={cn("flex flex-col gap-4", className)}>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        <InfoRow label="Revision">
          <span className="font-mono tabular-nums">{profile.revision}</span>
        </InfoRow>
        <InfoRow label="Availability">
          <AgentProfileAvailability available={profile.available} />
        </InfoRow>
        <InfoRow label="Role">{agentDefaults.role}</InfoRow>
        <InfoRow label="Max tasks">
          <span className="font-mono tabular-nums">{agentDefaults.maxTasks}</span>
        </InfoRow>
        <InfoRow label="Source template">
          <span className="font-mono text-xs break-all">{profile.sourceTemplateName}</span>
        </InfoRow>
        <InfoRow label="Capabilities" className="col-span-2 sm:col-span-3">
          {agentDefaults.capabilities.length ? (
            <span className="flex flex-wrap gap-1">
              {agentDefaults.capabilities.map((capability) => (
                <Badge
                  key={capability}
                  variant="outline"
                  size="tag"
                  className="font-mono normal-case"
                >
                  {capability}
                </Badge>
              ))}
            </span>
          ) : (
            <span className="text-muted-foreground">None</span>
          )}
        </InfoRow>
      </div>

      <section aria-label="Instruction files" className="flex flex-col gap-1">
        <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Instruction files
        </h3>
        {AGENT_PROFILE_DOCUMENTS.map(({ field, label }) => (
          <CollapsibleSection
            key={field}
            title={label}
            // A file name is an identifier: keep its case.
            titleClassName="font-mono normal-case"
            badge={
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {files[field] ? `${lineCount(files[field])} lines` : "Empty"}
              </span>
            }
          >
            <FileBody text={files[field]} label={label} />
          </CollapsibleSection>
        ))}
      </section>

      <section aria-label="Setup script" className="flex flex-col gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          <TerminalSquare className="h-3.5 w-3.5" aria-hidden />
          Setup script
        </h3>
        {files.setupScript ? (
          <>
            {setupNote}
            <FileBody text={files.setupScript} label="Setup script" />
          </>
        ) : (
          <p className="text-sm text-muted-foreground">This profile has no setup script.</p>
        )}
      </section>
    </div>
  );
}
