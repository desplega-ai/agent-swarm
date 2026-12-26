import { ExternalLink, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { ImagePreview } from "@/components/shared/image-preview";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InfoTip } from "@/components/ui/info-tip";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isTruthyConfigValue, useSwarmConfig } from "@/hooks/use-swarm-config";
import { AVATAR_COLOR_INPUT_FALLBACK } from "@/lib/agent-color";
import type { ConfigCatalogEntry } from "@/lib/configuration-catalog";
import { formatDuration, isJsonObject } from "@/lib/configuration-values";
import { ConfigurationMultiselect } from "./configuration-multiselect";
import { DurationInput } from "./duration-input";

// Radix `SelectItem` rejects an empty string value, so "fall back to the
// default" needs its own sentinel. It never reaches the API — picking it
// deletes the DB row instead.
const UNSET_SENTINEL = "__unset__";

export interface ConfigurationRowProps {
  entry: ConfigCatalogEntry;
  /** Whether the key is currently present in the API server's `process.env`. */
  inEnv: boolean;
  /** Rewrite a typed value before it is saved (e.g. a URL to its bare hostname). */
  normalize?: (value: string) => string;
  /** Called after a value is sent for saving. */
  onSave?: (value: string) => void;
}

export function ConfigurationRow({ entry, inEnv, normalize, onSave }: ConfigurationRowProps) {
  const { config, value: savedValue, save, reset, isSaving, isLoading } = useSwarmConfig(entry.key);
  const inputId = `config-${entry.key}`;
  const isPending = isSaving || isLoading;
  const iconDisabled = !!entry.emptyDisablesIcon && savedValue?.trim() === "";
  // Saved, but the server has not loaded it into its environment yet.
  const notLive = config !== undefined && !inEnv && !entry.appliesOnSave;
  // An unset control shows its default itself, except when its placeholder is another text.
  const showDefault =
    config === undefined &&
    !inEnv &&
    entry.kind !== "boolean" &&
    entry.kind !== "enum" &&
    entry.kind !== "multiselect" &&
    (entry.emptyDisablesIcon ||
      (entry.placeholder !== undefined && entry.placeholder !== entry.defaultValue));
  const defaultText =
    entry.defaultValue &&
    (entry.unit ? formatDuration(entry.defaultValue, entry.unit) : entry.defaultValue);

  // Text/number rows are draft-edited and committed with an explicit Save.
  // Re-sync whenever the server value changes underneath us (save, reset,
  // reload, or another tab).
  const initialDraft =
    savedValue ?? (entry.kind === "multiselect" ? entry.defaultValue : undefined) ?? "";
  const [draft, setDraft] = useState(initialDraft);
  useEffect(() => {
    setDraft(initialDraft);
  }, [initialDraft]);

  const isDirty = draft !== initialDraft;
  const invalidDraft =
    entry.kind === "number"
      ? draft !== "" &&
        (!Number.isFinite(Number(draft)) ||
          (entry.unit !== undefined && !Number.isInteger(Number(draft))))
      : entry.kind === "json" && !isJsonObject(draft);

  // A key present in the server's `process.env` with no DB row: the API only
  // exposes presence, never the env value, so rendering a control seeded from
  // the catalog default would misreport the live setting. Show a read-only
  // marker until the operator explicitly opts into overriding it.
  const [isOverriding, setIsOverriding] = useState(false);
  const envOnly = inEnv && config === undefined;
  const showEnvOnly = envOnly && !isOverriding;

  // While overriding an env-only boolean/enum, the control edits a local draft
  // committed by an explicit Save — persisting on change would make the
  // initially displayed value (often exactly what the operator wants, e.g.
  // default "false" to override RBAC_ENABLED=true) impossible to save.
  const isDraftOverride = envOnly && isOverriding;
  const [choiceDraft, setChoiceDraft] = useState<string | null>(null);

  function beginOverride() {
    setDraft(
      entry.kind === "number" && !Number.isFinite(Number(entry.defaultValue))
        ? ""
        : (entry.defaultValue ?? ""),
    );
    setChoiceDraft(
      entry.kind === "boolean"
        ? isTruthyConfigValue(entry.defaultValue)
          ? "true"
          : "false"
        : (entry.defaultValue ?? null),
    );
    setIsOverriding(true);
  }

  // Once a DB row exists (or disappears again) drop back to the default view.
  useEffect(() => {
    if (config !== undefined) {
      setIsOverriding(false);
      setChoiceDraft(null);
    }
  }, [config]);

  function handleSave(value: string) {
    const next =
      entry.emptyDisablesIcon && value.trim() === "" ? "" : normalize ? normalize(value) : value;
    save(next, { description: [entry.description, entry.help].filter(Boolean).join(" ") });
    if (next !== value) setDraft(next);
    onSave?.(next);
  }

  function cancelOverride() {
    setDraft(initialDraft);
    setChoiceDraft(null);
    setIsOverriding(false);
  }

  const cancelOverrideButton = envOnly ? (
    <button
      type="button"
      onClick={cancelOverride}
      className="text-xs text-muted-foreground underline hover:text-foreground shrink-0"
    >
      Cancel
    </button>
  ) : null;

  // Any saved row gets a remove action, even when it equals the catalog
  // default: the row still overrides the deployment env, and removing it is
  // the only way back to inheriting that env value. The slot stays reserved
  // on `sm+` so every row's control shares one right edge.
  const resetButton = config ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-8 w-8 shrink-0"
          onClick={() =>
            reset(entry.emptyDisablesIcon ? `Removed saved value for ${entry.key}` : undefined)
          }
          disabled={isPending}
          aria-label={`Remove the saved value for ${entry.key}`}
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">
        Remove the saved value. The environment value applies again, or the default
        {defaultText ? ` (${defaultText})` : ""}.
      </TooltipContent>
    </Tooltip>
  ) : (
    <span aria-hidden="true" className="hidden h-8 w-8 shrink-0 sm:block" />
  );

  const textInput = (
    <Input
      id={inputId}
      type={entry.kind === "number" ? "number" : "text"}
      step={entry.kind === "number" ? "any" : undefined}
      value={draft}
      placeholder={
        entry.emptyDisablesIcon
          ? (entry.placeholder ?? "Enter shortcode")
          : (entry.placeholder ?? entry.defaultValue)
      }
      aria-describedby={`${inputId}-help`}
      disabled={isPending}
      onChange={(event) => setDraft(event.target.value)}
      className="min-w-0 w-full font-mono text-xs"
    />
  );

  return (
    <div
      id={`setting-${entry.key}`}
      className="flex scroll-mt-6 flex-col gap-3 py-4 sm:flex-row sm:items-start sm:justify-between sm:gap-6"
    >
      <div className="min-w-0 space-y-1 sm:flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <Label
            htmlFor={showEnvOnly || iconDisabled ? undefined : inputId}
            className="text-sm font-medium"
          >
            {entry.label}
          </Label>
          <code className="font-mono text-meta text-muted-foreground select-text">{entry.key}</code>
          {entry.restartRequired && (
            <Badge
              variant="outline"
              size="tag"
              className="border-status-warning/30 text-status-warning-strong"
            >
              Restart required
            </Badge>
          )}
          {notLive && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge
                  variant="outline"
                  size="tag"
                  tabIndex={0}
                  className="cursor-help border-status-warning/30 text-status-warning-strong"
                >
                  Not live yet
                </Badge>
              </TooltipTrigger>
              <TooltipContent className="max-w-xs">
                Saved, but the API server has not loaded it. Reload the config or restart the
                server.
              </TooltipContent>
            </Tooltip>
          )}
          {entry.help ? <InfoTip content={entry.help} /> : null}
          {entry.docsUrl && (
            <a
              href={entry.docsUrl}
              target="_blank"
              rel="noreferrer"
              className="hit-area text-muted-foreground hover:text-foreground"
              aria-label={`Documentation for ${entry.key}`}
              title="Open documentation"
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
        </div>
        <p id={`${inputId}-help`} className="text-xs text-muted-foreground">
          {entry.description}
          {entry.help ? <span className="sr-only"> {entry.help}</span> : null}
        </p>
        {entry.resolvesTo && (
          <p className="text-xs text-muted-foreground" data-testid={`resolves-to-${entry.key}`}>
            Resolves to{" "}
            {entry.resolvesTo.model ? (
              <code className="font-mono text-foreground">{entry.resolvesTo.model}</code>
            ) : (
              <span>nothing in the catalog</span>
            )}
            {entry.resolvesTo.alias && (
              <>
                {" "}
                via <code className="font-mono">{entry.resolvesTo.alias}</code>
              </>
            )}{" "}
            (
            {entry.resolvesTo.source === "tier-config"
              ? "configured"
              : entry.resolvesTo.fellBack
                ? "configured value matched nothing, built-in default"
                : "built-in default"}
            )
          </p>
        )}
        {showDefault && defaultText && (
          <p className="text-xs text-muted-foreground">
            Default: <code className="font-mono">{defaultText}</code>
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 shrink-0 sm:w-80 sm:justify-end">
        {entry.emptyDisablesIcon &&
          (iconDisabled ? (
            <>
              <output className="text-xs text-muted-foreground">No icon</output>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isPending}
                onClick={() => handleSave(entry.defaultValue ?? "")}
              >
                Restore icon
              </Button>
              {resetButton}
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isPending}
              onClick={() => handleSave("")}
            >
              No icon
            </Button>
          ))}
        {showEnvOnly && (
          <>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="text-xs text-muted-foreground cursor-help">
                  Set in environment
                </span>
              </TooltipTrigger>
              <TooltipContent className="max-w-xs">
                {entry.appliesOnSave
                  ? "The deployment sets this value. An override applies at once."
                  : "The deployment sets this value, and the dashboard cannot read it. An override applies on the next reload."}
              </TooltipContent>
            </Tooltip>
            <Button type="button" size="sm" variant="outline" onClick={beginOverride}>
              Override
            </Button>
          </>
        )}

        {!showEnvOnly && entry.kind === "boolean" && (
          <>
            <Switch
              id={inputId}
              checked={
                isDraftOverride
                  ? choiceDraft === "true"
                  : isTruthyConfigValue(savedValue ?? entry.defaultValue)
              }
              disabled={isPending}
              onCheckedChange={(checked) => {
                const next = checked ? "true" : "false";
                if (isDraftOverride) {
                  setChoiceDraft(next);
                } else {
                  handleSave(next);
                }
              }}
            />
            {isDraftOverride && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isPending}
                onClick={() => handleSave(choiceDraft === "true" ? "true" : "false")}
              >
                Save
              </Button>
            )}
            {cancelOverrideButton}
            {resetButton}
          </>
        )}

        {!showEnvOnly && entry.kind === "enum" && (
          <>
            <Select
              value={
                isDraftOverride ? (choiceDraft ?? UNSET_SENTINEL) : savedValue || UNSET_SENTINEL
              }
              disabled={isPending}
              onValueChange={(next) => {
                if (isDraftOverride) {
                  setChoiceDraft(next === UNSET_SENTINEL ? null : next);
                  return;
                }
                if (next === UNSET_SENTINEL) {
                  reset();
                  return;
                }
                handleSave(next);
              }}
            >
              <SelectTrigger id={inputId} className="min-w-0 flex-1 sm:w-56 sm:flex-none">
                <SelectValue placeholder="Not set" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={UNSET_SENTINEL}>
                  {entry.defaultValue ? `Default (${entry.defaultValue})` : "Not set"}
                </SelectItem>
                {savedValue && !entry.options?.includes(savedValue) && (
                  <SelectItem value={savedValue}>{savedValue} (unrecognized)</SelectItem>
                )}
                {(entry.options ?? []).map((opt) => (
                  <SelectItem key={opt} value={opt}>
                    {opt}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {isDraftOverride && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isPending || choiceDraft === null}
                onClick={() => choiceDraft !== null && handleSave(choiceDraft)}
              >
                Save
              </Button>
            )}
            {cancelOverrideButton}
            {resetButton}
          </>
        )}

        {!showEnvOnly && !iconDisabled && entry.kind !== "boolean" && entry.kind !== "enum" && (
          <>
            {entry.unit ? (
              <DurationInput
                id={inputId}
                value={draft}
                nativeUnit={entry.unit}
                defaultValue={entry.defaultValue}
                disabled={isPending}
                onChange={setDraft}
              />
            ) : entry.kind === "multiselect" ? (
              <ConfigurationMultiselect
                id={inputId}
                value={draft}
                options={entry.options ?? []}
                disabled={isPending}
                onChange={setDraft}
              />
            ) : entry.kind === "json" ? (
              <Textarea
                id={inputId}
                value={draft}
                placeholder={entry.defaultValue}
                disabled={isPending}
                onChange={(event) => setDraft(event.target.value)}
                aria-invalid={invalidDraft}
                className="min-w-0 font-mono text-xs"
                rows={4}
              />
            ) : (
              <>
                {entry.kind === "color" && (
                  <Input
                    type="color"
                    aria-label={`${entry.label} picker`}
                    value={/^#[0-9a-f]{6}$/i.test(draft) ? draft : AVATAR_COLOR_INPUT_FALLBACK}
                    disabled={isPending}
                    onChange={(event) => setDraft(event.target.value)}
                    className="w-10 shrink-0 p-1"
                  />
                )}
                {entry.preview === "image" ? (
                  <div className="flex w-full min-w-0 items-center gap-2">
                    <ImagePreview src={draft} label={entry.label} />
                    {textInput}
                  </div>
                ) : (
                  textInput
                )}
              </>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                (!isDirty &&
                  !isDraftOverride &&
                  !(entry.emptyDisablesIcon && config === undefined)) ||
                isPending ||
                invalidDraft ||
                (entry.kind === "number" && draft === "" && !config)
              }
              onClick={() =>
                entry.kind === "number" && draft.trim() === "" ? reset() : handleSave(draft)
              }
            >
              Save
            </Button>
            {cancelOverrideButton}
            {resetButton}
            {invalidDraft && draft !== "" && (
              <p role="alert" className="w-full text-xs text-status-error-strong">
                {entry.kind === "json"
                  ? "Enter a valid JSON object."
                  : entry.unit
                    ? `Use a whole number of ${entry.unit}.`
                    : "Enter a finite number."}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
