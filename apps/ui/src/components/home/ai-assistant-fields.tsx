import { type ReactNode, useId } from "react";
import { Input } from "@/components/ui/input";
import { SettingsRow } from "@/components/ui/settings-row";
import {
  ACQUISITION_PROMPT_MAX,
  AI_ASSISTANTS,
  AI_PROMPT_NOTE,
  type AiAssistant,
} from "@/lib/company-profile";
import { OptionChips } from "@/pages/setup/steps/name/option-chips";

/**
 * The follow-up to "An AI assistant" in the setup step and the Home card:
 * "Which one?" chips and an optional "What did you ask?" box, with the note
 * that the text goes to the Agent Swarm team.
 */
export function AiAssistantFields({
  assistant,
  onAssistantChange,
  prompt,
  onPromptChange,
  onPromptBlur,
  disabled,
  status,
}: {
  assistant: AiAssistant | null;
  onAssistantChange: (assistant: AiAssistant) => void;
  prompt: string;
  onPromptChange: (prompt: string) => void;
  onPromptBlur?: () => void;
  disabled?: boolean;
  /** Shown after the "What did you ask?" label, such as a save indicator. */
  status?: ReactNode;
}) {
  const promptId = useId();
  return (
    <>
      <SettingsRow label="Which one?">
        <OptionChips
          aria-label="Which one?"
          options={AI_ASSISTANTS}
          value={assistant}
          onValueChange={(value) => {
            if (!disabled) onAssistantChange(value);
          }}
        />
      </SettingsRow>
      <SettingsRow
        label={
          <>
            What did you ask? (optional)
            {status}
          </>
        }
        htmlFor={promptId}
        helper={AI_PROMPT_NOTE}
      >
        <Input
          id={promptId}
          value={prompt}
          maxLength={ACQUISITION_PROMPT_MAX}
          placeholder="Open-source tool to run a team of coding agents"
          disabled={disabled}
          onChange={(event) => onPromptChange(event.target.value)}
          onBlur={onPromptBlur}
        />
      </SettingsRow>
    </>
  );
}
