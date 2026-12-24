import { nearestReasoningLevel, openAICompatibleKeyVars } from "@desplega/model-catalog";
import { AlertTriangle, ArrowUpCircle, Info, Save } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import {
  useAgentRuntime,
  useSetAgentHarnessProvider,
  useUpdateAgentRuntime,
} from "@/api/hooks/use-agents";
import { useResolvedConfigs } from "@/api/hooks/use-config-api";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useEnvPresence } from "@/api/hooks/use-integrations-meta";
import { useModelProfileCheck, useModelProfiles } from "@/api/hooks/use-model-profiles";
import { useModelsCatalog, useModelsSnapshot } from "@/api/hooks/use-models-catalog";
import {
  type AcpSessionConfigOption,
  type AcpTarget,
  type Agent,
  type ClaudeTransport,
  type ModelProfileCheckRow,
  REASONING_EFFORT_LEVELS,
  type ReasoningEffortLevel,
} from "@/api/types";
import { HarnessIcon } from "@/components/shared/harness-icon";
import {
  formatCacheRates,
  formatContext,
  formatCost,
  ModelCombobox,
  ModelStatusBadge,
} from "@/components/shared/model-combobox";
import { ModelEffortLabel } from "@/components/shared/model-effort-label";
import { ProviderIcon } from "@/components/shared/provider-icon";
import {
  AUTO_DESCRIPTION,
  AUTO_LABEL,
  REASONING_EFFORT_DESCRIPTION,
  REASONING_EFFORT_LABEL,
  ReasoningEffortIcon,
} from "@/components/shared/reasoning-effort-icon";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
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
import { ACP_TARGET_CATALOG } from "@/lib/acp-target-catalog";
import {
  effortAfterChange,
  effortLevelsFor,
  findKnownModel,
  findModelOption,
  HARNESS_LABEL,
  harnessSupportsModelSelection,
  isLocalHarness,
  type LiveBedrockStatus,
  LOCAL_HARNESSES,
  type LocalHarnessProvider,
  type ModelOption,
  modelGroupsForAcpTarget,
  modelGroupsForHarness,
  pickDefaultModelForHarness,
} from "@/lib/agent-runtime-models";
import { useIsAdmin } from "@/lib/use-can";
import { cn } from "@/lib/utils";

/** Unset sentinel: no `REASONING_EFFORT_OVERRIDE` (harness-native default). */
type EffortValue = ReasoningEffortLevel | "";
type ClaudeTransportSelection = ClaudeTransport | "inherit";
type ClaudeHarnessChoice = "claude:sdk" | "claude:cli";
type ClaudeEditorHarness = ClaudeHarnessChoice | "claude:inherit";

const RUNTIME_EDIT_MIN_VERSION = "1.77.2";
const ACP_RUNTIME_EDIT_MIN_VERSION = "1.142.0";

const CLAUDE_HARNESS_CHOICES: ReadonlyArray<{
  value: ClaudeHarnessChoice;
  transport: ClaudeTransport;
  label: string;
}> = [
  { value: "claude:sdk", transport: "sdk", label: "Claude SDK" },
  { value: "claude:cli", transport: "cli", label: "Claude CLI" },
];

const NON_CLAUDE_LOCAL_HARNESSES = LOCAL_HARNESSES.filter(
  (h): h is Exclude<LocalHarnessProvider, "claude"> => h !== "claude",
);

function claudeHarnessLabel(transport: ClaudeTransport): string {
  return transport === "sdk" ? "Claude SDK" : "Claude CLI";
}

/**
 * Devin runs in Cognition's cloud, so the runtime API (local harnesses) cannot
 * set it. The editor switches to it through PATCH /harness-provider instead,
 * which sets only the harness: model and effort do not apply.
 */
type EditorHarness = LocalHarnessProvider | ClaudeEditorHarness | "devin";
const DEVIN_CREDENTIAL_KEYS = ["DEVIN_API_KEY", "DEVIN_ORG_ID"];

const CREDENTIAL_KEYS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "CODEX_OAUTH",
  "CODEX_GATEWAY_BASE_URL",
  "CODEX_GATEWAY_API_KEY",
  "DEEPSEEK_API_KEY",
  "AMP_API_KEY",
  "CURSOR_API_KEY",
  "GROK_BUILD_API_KEY",
  "XAI_API_KEY",
  "ANTIGRAVITY_OAUTH",
  "GEMINI_API_KEY",
  "AGY_ADC_AUTH",
  "OPENCODE_API_KEY",
  "MISTRAL_API_KEY",
  // OpenAI-compatible registry provider keys, canonical and alias.
  ...openAICompatibleKeyVars(),
  ...DEVIN_CREDENTIAL_KEYS,
];

function configuredModel(configs: { key: string; value: string }[] | undefined): string {
  return configs?.find((c) => c.key === "MODEL_OVERRIDE")?.value ?? "";
}

/** The agent's saved default model profile (`MODEL_PROFILE`), or "" for none. */
function configuredModelProfile(configs: { key: string; value: string }[] | undefined): string {
  return configs?.find((c) => c.key === "MODEL_PROFILE")?.value ?? "";
}

/** Select value for "no model profile": Radix Select items cannot use "". */
const NO_MODEL_PROFILE = "__none__";

const MODEL_PROFILE_CHECK_LABEL: Record<ModelProfileCheckRow["check"], string> = {
  harness: "Harness",
  model: "Model",
  "harness-credentials": "Credentials",
  "credential-allowlist": "Key allowlist",
};

function modelProfileCheckLine(row: ModelProfileCheckRow): string {
  return `${MODEL_PROFILE_CHECK_LABEL[row.check] ?? row.check}: ${row.detail ?? row.state}`;
}

function configuredEffort(configs: { key: string; value: string }[] | undefined): EffortValue {
  const raw = configs?.find((c) => c.key === "REASONING_EFFORT_OVERRIDE")?.value;
  return (REASONING_EFFORT_LEVELS as readonly string[]).includes(raw ?? "")
    ? (raw as ReasoningEffortLevel)
    : "";
}

function configuredValue(
  configs: { key: string; value: string }[] | undefined,
  key: string,
): string {
  return configs?.find((config) => config.key === key)?.value ?? "";
}

function configuredAcpCommand(configs: { key: string; value: string }[] | undefined): string {
  return configuredValue(configs, "ACP_TARGET_COMMAND") || configuredValue(configs, "ACP_COMMAND");
}

function configuredStringList(
  configs: { key: string; value: string }[] | undefined,
  key: string,
  fallbackSeparator: RegExp,
): string[] {
  const raw = configuredValue(configs, key).trim();
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value;
  } catch {
    // Fall through to the runtime-compatible legacy representation.
  }
  return raw.split(fallbackSeparator).filter(Boolean);
}

export function configuredAcpInvocation(configs: { key: string; value: string }[] | undefined): {
  command: string;
  args: string[];
} {
  const command = configuredAcpCommand(configs).trim();
  const args = configuredStringList(configs, "ACP_TARGET_ARGS", /\s+/);
  if (!command || args.length > 0) return { command, args };

  const [executable = "", ...inlineArgs] = command.split(/\s+/).filter(Boolean);
  return { command: executable, args: inlineArgs };
}

function lines(value: string): string[] {
  return value
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function configuredAcpTarget(
  configs: { key: string; value: string }[] | undefined,
  fallback: AcpTarget,
): AcpTarget {
  const target = configuredValue(configs, "ACP_TARGET");
  return ACP_TARGET_CATALOG.some((entry) => entry.id === target) ? (target as AcpTarget) : fallback;
}

export function AgentRuntimeSettings({ agent }: { agent: Agent }) {
  const initialHarness = isLocalHarness(agent.harnessProvider) ? agent.harnessProvider : "claude";
  const configsQuery = useResolvedConfigs({ agentId: agent.id });
  const runtimeQuery = useAgentRuntime(agent.id);
  const envPresenceQuery = useEnvPresence(CREDENTIAL_KEYS);
  const updateRuntime = useUpdateAgentRuntime();
  const setHarnessProvider = useSetAgentHarnessProvider();
  const gate = useFeatureGate(RUNTIME_EDIT_MIN_VERSION);
  const acpGate = useFeatureGate(ACP_RUNTIME_EDIT_MIN_VERSION);
  const isAdmin = useIsAdmin();

  const configs = configsQuery.data ?? [];
  const [harness, setHarness] = useState<LocalHarnessProvider>(initialHarness);
  // The local harness state keeps its own default underneath a Devin pick, so
  // switching back to a local harness restores a valid model.
  const [devinSelected, setDevinSelected] = useState(agent.harnessProvider === "devin");
  const [model, setModel] = useState(() => configuredModel(configs));
  // "" = no model profile: the model and effort below apply.
  const [modelProfile, setModelProfile] = useState(() => configuredModelProfile(configs));
  const [customMode, setCustomMode] = useState(false);
  const [effort, setEffort] = useState<EffortValue>("");
  // Pending unsaved Claude transport edit. Cleared only on Save success or agent/harness switch,
  // never on background runtime refetches, so edits survive refreshes and unrelated saves omit `claude`.
  const [pendingClaudeTransport, setPendingClaudeTransport] =
    useState<ClaudeTransportSelection | null>(null);
  // Holds the transport just saved until `runtimeQuery.data` refetches past `fromServerKey`,
  // avoiding a brief flicker back to stale server data after clearing `pendingClaudeTransport`.
  const [savedClaudeTransport, setSavedClaudeTransport] = useState<{
    transport: ClaudeTransportSelection;
    fromServerKey: string | null;
  } | null>(null);
  const [acpTarget, setAcpTarget] = useState<AcpTarget>(
    configuredAcpTarget(configs, initialHarness === "acp" ? "custom" : "opencode"),
  );
  const [acpCommand, setAcpCommand] = useState(() => configuredAcpInvocation(configs).command);
  const [acpArgs, setAcpArgs] = useState(() => configuredAcpInvocation(configs).args.join("\n"));
  const [acpEnvKeys, setAcpEnvKeys] = useState(() =>
    configuredStringList(configs, "ACP_TARGET_ENV_KEYS", /\s*,\s*/).join("\n"),
  );
  const [acpModelEnvKey, setAcpModelEnvKey] = useState(() =>
    configuredValue(configs, "ACP_MODEL_ENV_KEY"),
  );
  const modelSelectionEnabled = !devinSelected && harnessSupportsModelSelection(harness);
  const acpSelected = !devinSelected && harness === "acp";
  const claudeSelected = !devinSelected && harness === "claude";
  const missingDevinKeys = DEVIN_CREDENTIAL_KEYS.filter(
    (key) => envPresenceQuery.data?.[key] === false,
  );
  const modelProfilesQuery = useModelProfiles({ harness });
  const modelProfiles = modelProfilesQuery.data ?? [];
  const modelProfileActive = modelSelectionEnabled && modelProfile !== "";
  const selectedModelProfile = modelProfileActive
    ? (modelProfiles.find((p) => p.name === modelProfile) ?? null)
    : null;
  // The check endpoint judges the agent's SAVED harness. After a harness
  // switch in the form, the PATCH runs the same check against the new one.
  const modelProfileCheckable = modelProfileActive && agent.harnessProvider === harness;
  const modelProfileCheckQuery = useModelProfileCheck(
    agent.id,
    modelProfileCheckable ? modelProfile : null,
  );
  const modelProfileChecks = modelProfileCheckQuery.data?.profiles[0]?.checks ?? [];
  const modelProfileFailures = modelProfileChecks.filter((row) => row.state === "fail");
  const modelProfileNotes = modelProfileChecks.filter(
    (row) => row.state === "warn" || row.state === "unverified",
  );
  const modelProfileFails = modelProfileCheckable && modelProfileFailures.length > 0;

  const liveBedrockStatus = useMemo<LiveBedrockStatus | null>(
    () =>
      agent.credStatus?.bedrock != null
        ? {
            ready: agent.credStatus.bedrock.ready,
            models: agent.credStatus.bedrock.models,
            error: agent.credStatus.bedrock.error,
          }
        : null,
    [agent.credStatus?.bedrock],
  );
  const liveOpencodeGoModels = agent.credStatus?.opencodeGo?.models ?? null;
  const reportedPiModelIds = agent.credStatus?.piModelIds ?? null;
  const catalogQuery = useModelsCatalog();
  const snapshotLoaded = useModelsSnapshot();
  const liveCatalog = catalogQuery.data?.providers ?? null;
  const claudeWorkerReady = agent.harnessProvider === "claude" && agent.credStatus?.ready === true;
  const getModelGroups = useCallback(
    (targetHarness: LocalHarnessProvider) =>
      modelGroupsForHarness(
        targetHarness,
        configs,
        envPresenceQuery.data,
        liveBedrockStatus,
        liveCatalog,
        liveOpencodeGoModels,
        targetHarness === "pi" ? reportedPiModelIds : null,
        claudeWorkerReady,
      ),
    [
      configs,
      envPresenceQuery.data,
      liveBedrockStatus,
      liveCatalog,
      liveOpencodeGoModels,
      reportedPiModelIds,
      claudeWorkerReady,
    ],
  );
  const groups = useMemo(() => getModelGroups(harness), [getModelGroups, harness]);
  // A model profile picks the model and effort: the controls show its values,
  // and the form's own model and effort stay underneath for "None".
  const shownModel = selectedModelProfile?.model ?? model;
  const modelOption = findModelOption(shownModel, groups);
  // Exactly what the API accepts for this harness and model (empty for a custom
  // or unlisted model): the picker offers these and nothing else. An effort the
  // pair cannot take is not sent, whatever the state still holds.
  const effortLevels = useMemo(
    () => effortLevelsFor(harness, shownModel, liveCatalog),
    [harness, shownModel, liveCatalog],
  );
  const shownEffort: EffortValue = selectedModelProfile
    ? (selectedModelProfile.effort ?? "")
    : effort && effortLevels.includes(effort)
      ? effort
      : "";
  const shownConfiguredModel = devinSelected ? configuredModel(configs) : shownModel;
  const acpModelGroups = useMemo(
    () => modelGroupsForAcpTarget(acpTarget, liveCatalog),
    [acpTarget, liveCatalog],
  );
  const acpModelOption = findModelOption(model, acpModelGroups);
  const latestModel = agent.credStatus?.latestModel ?? null;
  const inheritedClaudeTransport = runtimeQuery.data?.claude.inheritedTransport ?? "cli";
  const serverClaudeTransport: ClaudeTransportSelection | undefined = runtimeQuery.data
    ? (runtimeQuery.data.claude.transport ?? "inherit")
    : undefined;
  const serverRuntimeKey = runtimeQuery.data
    ? `${runtimeQuery.data.claude.transport ?? "inherit"}|${runtimeQuery.data.claude.effectiveTransport}|${runtimeQuery.data.claude.inheritedTransport}`
    : null;
  const committedClaudeTransport: ClaudeTransportSelection | undefined =
    savedClaudeTransport !== null && savedClaudeTransport.fromServerKey === serverRuntimeKey
      ? savedClaudeTransport.transport
      : serverClaudeTransport;
  const activeClaudeTransport: ClaudeTransportSelection | undefined =
    pendingClaudeTransport ?? committedClaudeTransport;
  const effectiveClaudeTransport: ClaudeTransport | null =
    activeClaudeTransport === "inherit"
      ? (runtimeQuery.data?.claude.inheritedTransport ?? agent.claudeTransport ?? null)
      : (activeClaudeTransport ??
        runtimeQuery.data?.claude.effectiveTransport ??
        agent.claudeTransport ??
        null);
  const claudeBridgeEffective = runtimeQuery.data?.claude.bridgeEffective === true;
  const claudeBridgeConflict =
    claudeSelected && claudeBridgeEffective && effectiveClaudeTransport === "sdk";
  const claudeRuntimeUnsupported = runtimeQuery.data === null;
  const claudeRuntimeUnavailable =
    claudeSelected && (runtimeQuery.isError || runtimeQuery.data === undefined);
  const isInheritedClaudeTransport =
    claudeSelected &&
    !claudeRuntimeUnsupported &&
    runtimeQuery.data != null &&
    activeClaudeTransport === "inherit";
  const isPinnedClaudeTransport =
    claudeSelected &&
    !claudeRuntimeUnsupported &&
    runtimeQuery.data != null &&
    (activeClaudeTransport === "cli" || activeClaudeTransport === "sdk");
  const editorHarnessValue: EditorHarness = devinSelected
    ? "devin"
    : harness === "claude"
      ? !claudeRuntimeUnsupported && effectiveClaudeTransport
        ? activeClaudeTransport === "inherit"
          ? "claude:inherit"
          : (`claude:${effectiveClaudeTransport}` as ClaudeHarnessChoice)
        : "claude"
      : harness;
  const editorHarnessTriggerLabel = devinSelected
    ? HARNESS_LABEL.devin
    : harness === "claude"
      ? !claudeRuntimeUnsupported && effectiveClaudeTransport
        ? claudeHarnessLabel(effectiveClaudeTransport)
        : HARNESS_LABEL.claude
      : HARNESS_LABEL[harness];

  // Re-syncs the editable fields from PERSISTED settings only when those
  // settings actually change. The async inputs (env presence, Bedrock probe,
  // live catalog — which also refetches on an interval) stay in the dependency
  // list because the default-model pick reads them, but their arrival must not
  // reinitialize the form and discard in-progress edits — hence the syncKey
  // guard. The lazily loaded snapshot is handled below: only a default model
  // picked before it landed is picked again.
  const syncKey = [
    agent.id,
    agent.harnessProvider,
    initialHarness,
    configuredModel(configs),
    configuredEffort(configs),
    configuredModelProfile(configs),
    configuredValue(configs, "ACP_TARGET"),
    configuredValue(configs, "ACP_TARGET_COMMAND"),
    configuredValue(configs, "ACP_COMMAND"),
    configuredValue(configs, "ACP_TARGET_ARGS"),
    configuredValue(configs, "ACP_TARGET_ENV_KEYS"),
    configuredValue(configs, "ACP_MODEL_ENV_KEY"),
  ].join("|");
  const lastSyncKey = useRef<string | null>(null);
  // The model the form picked by default (no stored model, or a harness switch
  // that dropped it), or null once the stored or the user's own model shows.
  const autoPickedModel = useRef<string | null>(null);
  useEffect(() => {
    if (lastSyncKey.current === syncKey) return;
    lastSyncKey.current = syncKey;
    const nextModel = configuredModel(configs);
    const nextGroups = getModelGroups(initialHarness);
    setHarness(initialHarness);
    setDevinSelected(agent.harnessProvider === "devin");
    const shown = nextModel || pickDefaultModelForHarness(initialHarness, nextGroups, liveCatalog);
    autoPickedModel.current = nextModel ? null : shown;
    setModel(shown);
    setEffort(harnessSupportsModelSelection(initialHarness) ? configuredEffort(configs) : "");
    setModelProfile(configuredModelProfile(configs));
    setAcpTarget(configuredAcpTarget(configs, initialHarness === "acp" ? "custom" : "opencode"));
    const invocation = configuredAcpInvocation(configs);
    setAcpCommand(invocation.command);
    setAcpArgs(invocation.args.join("\n"));
    setAcpEnvKeys(configuredStringList(configs, "ACP_TARGET_ENV_KEYS", /\s*,\s*/).join("\n"));
    setAcpModelEnvKey(configuredValue(configs, "ACP_MODEL_ENV_KEY"));
  }, [syncKey, agent.harnessProvider, configs, initialHarness, liveCatalog, getModelGroups]);

  // A default picked before the lazily loaded snapshot and the credentials
  // landed came from the registry sections alone, with every group disabled:
  // pick it again once they are in, unless the user chose a model since. Other
  // in-progress edits stay as they are.
  const defaultInputsReady =
    snapshotLoaded && !configsQuery.isPending && !envPresenceQuery.isPending;
  const repicked = useRef(false);
  useEffect(() => {
    if (!defaultInputsReady || repicked.current) return;
    repicked.current = true;
    if (autoPickedModel.current === null || autoPickedModel.current !== model) return;
    const next = pickDefaultModelForHarness(harness, groups, liveCatalog);
    autoPickedModel.current = next;
    if (next === model) return;
    setModel(next);
    setEffort((current) => effortAfterChange(current, harness, next, liveCatalog));
  }, [defaultInputsReady, harness, groups, liveCatalog, model]);

  const lastAgentId = useRef(agent.id);

  useEffect(() => {
    if (lastAgentId.current === agent.id) return;
    lastAgentId.current = agent.id;
    setPendingClaudeTransport(null);
    setSavedClaudeTransport(null);
  }, [agent.id]);

  useEffect(() => {
    if (savedClaudeTransport !== null && serverRuntimeKey !== savedClaudeTransport.fromServerKey) {
      setSavedClaudeTransport(null);
    }
  }, [savedClaudeTransport, serverRuntimeKey]);

  // An effort the new (harness, model) pair cannot take resets to Auto rather
  // than silently becoming a neighbouring level.
  function resetUnsupportedEffort(nextHarness: LocalHarnessProvider, nextModel: string) {
    setEffort((current) => effortAfterChange(current, nextHarness, nextModel, liveCatalog));
  }

  function changeModel(nextModel: string) {
    autoPickedModel.current = null;
    setModel(nextModel);
    resetUnsupportedEffort(harness, nextModel);
  }

  function resetClaudeTransportToDefault() {
    setPendingClaudeTransport(
      committedClaudeTransport === "inherit" && !updateRuntime.isPending ? null : "inherit",
    );
  }

  function changeEditorHarness(next: EditorHarness) {
    if (next === "devin") {
      setDevinSelected(true);
      setPendingClaudeTransport(null);
      return;
    }
    if (next === "claude:inherit") {
      resetClaudeTransportToDefault();
      return;
    }
    if (next === "claude:sdk" || next === "claude:cli") {
      const switchingIntoClaude = devinSelected || harness !== "claude";
      setDevinSelected(false);
      setPendingClaudeTransport(next === "claude:sdk" ? "sdk" : "cli");
      if (switchingIntoClaude) changeHarness("claude");
      return;
    }
    setDevinSelected(false);
    setPendingClaudeTransport(null);
    changeHarness(next);
  }

  function changeHarness(nextHarness: LocalHarnessProvider) {
    const nextGroups = getModelGroups(nextHarness);
    setHarness(nextHarness);
    // A model profile runs on one harness, and the picker lists only the
    // current harness's, so a pick that does not run on the new one is dropped.
    if ((selectedModelProfile?.harness ?? harness) !== nextHarness) setModelProfile("");
    if (nextHarness === "acp" && harness !== "acp") setAcpTarget("opencode");
    const nextModel = findModelOption(model, nextGroups)
      ? model
      : pickDefaultModelForHarness(nextHarness, nextGroups, liveCatalog);
    if (nextModel !== model) {
      autoPickedModel.current = nextModel;
      setModel(nextModel);
    }
    if (harnessSupportsModelSelection(nextHarness)) {
      resetUnsupportedEffort(nextHarness, nextModel);
    } else {
      setEffort("");
    }
  }

  // A saved runtime reaches the agent when its next task starts: a running task keeps its own.
  function savedToast() {
    const running = agent.capacity?.current ?? (agent.status === "busy" ? 1 : 0);
    toast.success(
      `Runtime settings saved. Applies to the next task${running > 0 ? ` (${running} running)` : ""}.`,
    );
  }

  const modelRequired = modelSelectionEnabled && !modelProfileActive && harness !== "pi";

  function save() {
    if (devinSelected) {
      setHarnessProvider.mutate(
        { id: agent.id, harnessProvider: "devin" },
        {
          onSuccess: savedToast,
          onError: (err) => toast.error(err instanceof Error ? err.message : "Update failed"),
        },
      );
      return;
    }
    if (modelRequired && !model.trim()) return;
    if (modelProfileFails) return;
    if (acpSelected && acpTarget === "custom" && !acpCommand.trim()) return;
    if (claudeBridgeConflict || claudeRuntimeUnavailable) return;
    const submittedClaudeTransport =
      harness === "claude" && !claudeRuntimeUnsupported ? pendingClaudeTransport : null;
    const submittedServerClaudeTransport = serverClaudeTransport;
    const submittedServerRuntimeKey = serverRuntimeKey;
    updateRuntime.mutate(
      {
        id: agent.id,
        harnessProvider: harness,
        // The server rejects `profile` next to `model`, and an effort change
        // clears the profile, so a profile save sends neither. Sending `model`
        // ("None") clears a saved profile.
        ...(modelProfileActive
          ? { profile: modelProfile }
          : {
              model: modelSelectionEnabled || acpSelected ? model.trim() || null : null,
              // The API rejects a model the catalog does not list unless it is flagged custom. A
              // model only a worker probe lists (a live Bedrock id) is in the picker but not in
              // the catalog.
              allowCustomModel:
                modelSelectionEnabled &&
                Boolean(model.trim()) &&
                !findKnownModel(model.trim(), liveCatalog ?? undefined),
              reasoningEffort: modelSelectionEnabled ? shownEffort || null : null,
            }),
        ...(acpSelected
          ? {
              acp:
                acpTarget === "custom"
                  ? {
                      target: acpTarget,
                      command: acpCommand.trim() || null,
                      args: lines(acpArgs),
                      envKeys: lines(acpEnvKeys),
                      modelEnvKey: acpModelEnvKey.trim() || null,
                    }
                  : { target: acpTarget },
            }
          : {}),
        ...(submittedClaudeTransport !== null
          ? {
              claude: {
                transport: submittedClaudeTransport === "inherit" ? null : submittedClaudeTransport,
              },
            }
          : {}),
      },
      {
        onSuccess: () => {
          if (submittedClaudeTransport !== null) {
            setSavedClaudeTransport(
              submittedClaudeTransport !== submittedServerClaudeTransport
                ? {
                    transport: submittedClaudeTransport,
                    fromServerKey: submittedServerRuntimeKey,
                  }
                : null,
            );
            setPendingClaudeTransport((current) =>
              current === submittedClaudeTransport ? null : current,
            );
          }
          savedToast();
        },
        onError: (err) => toast.error(err instanceof Error ? err.message : "Update failed"),
      },
    );
  }

  const disabledChoice =
    !devinSelected && !modelProfileActive && !customMode && modelOption
      ? !groups.find((g) => g.provider === modelOption.provider)?.enabled
      : false;

  if (
    agent.harnessProvider &&
    agent.harnessProvider !== "devin" &&
    !isLocalHarness(agent.harnessProvider)
  ) {
    return <UnsupportedHarnessNotice agent={agent} configuredModel={model} />;
  }

  if (!gate.supported) {
    return (
      <UnsupportedApiNotice
        agent={agent}
        modelOption={modelOption}
        configuredModel={model}
        currentVersion={gate.currentVersion}
        requiredVersion={gate.requiredVersion}
      />
    );
  }

  const showModelProfile =
    modelSelectionEnabled && (modelProfiles.length > 0 || modelProfileActive);

  const modelField = (
    <div className="space-y-1.5">
      <Label htmlFor="agent-model">Model</Label>
      {customMode && !modelProfileActive ? (
        <Input
          id="agent-model"
          value={model}
          onChange={(event) => changeModel(event.target.value)}
        />
      ) : (
        <ModelCombobox
          id="agent-model"
          value={shownModel}
          onChange={changeModel}
          groups={groups}
          selected={modelOption}
          disabled={modelProfileActive}
          placeholder={harness === "pi" ? "Default model" : undefined}
          clearLabel={harness === "pi" ? "Default model" : undefined}
        />
      )}
      {harness === "pi" && !reportedPiModelIds && !customMode && !modelProfileActive ? (
        <p className="text-xs text-muted-foreground">
          Pi model options appear after the worker reports its catalog.
        </p>
      ) : null}
      {modelProfileActive ? (
        <p className="text-xs text-muted-foreground">
          Set by the model profile. Choose None to pick a model.
        </p>
      ) : null}
    </div>
  );

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="agent-harness">Harness</Label>
            {isInheritedClaudeTransport ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="cursor-default text-xs leading-none text-muted-foreground">
                    Inherited
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-64">
                  Inheriting {claudeHarnessLabel(inheritedClaudeTransport)} from swarm config. Pick
                  Claude SDK or Claude CLI to pin for this agent.
                </TooltipContent>
              </Tooltip>
            ) : isPinnedClaudeTransport ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    disabled={updateRuntime.isPending || setHarnessProvider.isPending}
                    onClick={resetClaudeTransportToDefault}
                    className="cursor-pointer text-xs leading-none text-muted-foreground hover:text-foreground hover:underline disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:text-muted-foreground disabled:hover:no-underline"
                  >
                    Use default
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-64">
                  Clear override and inherit {claudeHarnessLabel(inheritedClaudeTransport)} from
                  swarm config.
                </TooltipContent>
              </Tooltip>
            ) : null}
          </div>
          <Select
            value={editorHarnessValue}
            onValueChange={(v) => changeEditorHarness(v as EditorHarness)}
          >
            <SelectTrigger
              id="agent-harness"
              className="w-full"
              aria-label="Harness"
              aria-invalid={claudeBridgeConflict}
            >
              <SelectValue>
                <span className="flex items-center gap-2">
                  <HarnessIcon
                    harness={devinSelected ? "devin" : harness}
                    className="h-4 w-4 opacity-100"
                  />
                  {editorHarnessTriggerLabel}
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {claudeRuntimeUnsupported ? (
                <SelectItem value="claude">
                  <span className="flex items-center gap-2">
                    <HarnessIcon harness="claude" className="h-4 w-4 opacity-100" />
                    {HARNESS_LABEL.claude}
                  </span>
                </SelectItem>
              ) : (
                CLAUDE_HARNESS_CHOICES.map((choice) => (
                  <SelectItem
                    key={choice.value}
                    value={choice.value}
                    disabled={choice.transport === "sdk" && claudeBridgeEffective}
                  >
                    <span className="flex items-center gap-2">
                      <HarnessIcon harness="claude" className="h-4 w-4 opacity-100" />
                      {choice.label}
                      {choice.transport === "sdk" && claudeBridgeEffective
                        ? " (Bridge active)"
                        : null}
                    </span>
                  </SelectItem>
                ))
              )}
              {NON_CLAUDE_LOCAL_HARNESSES.map((h) => (
                <SelectItem key={h} value={h}>
                  <span className="flex items-center gap-2">
                    <HarnessIcon harness={h} className="h-4 w-4 opacity-100" />
                    {HARNESS_LABEL[h]}
                  </span>
                </SelectItem>
              ))}
              {/* Devin cannot run a lead: a lead needs the swarm MCP, which Devin sessions lack. */}
              <SelectItem value="devin" disabled={agent.isLead}>
                <span className="flex items-center gap-2">
                  <HarnessIcon harness="devin" className="h-4 w-4 opacity-100" />
                  {HARNESS_LABEL.devin}
                  {agent.isLead ? " (workers only)" : null}
                </span>
              </SelectItem>
            </SelectContent>
          </Select>
          {claudeSelected && runtimeQuery.isError ? (
            <p className="text-xs text-muted-foreground">
              Claude runtime settings are unavailable. Refresh the page before saving.
            </p>
          ) : claudeSelected && claudeRuntimeUnsupported ? (
            <p className="text-xs text-muted-foreground">
              Claude transport selection requires a newer API. Other runtime settings remain
              available.
            </p>
          ) : claudeSelected && !runtimeQuery.data ? (
            <p className="text-xs text-muted-foreground">Loading Claude runtime settings.</p>
          ) : null}
        </div>

        {showModelProfile ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="model-profile">Model profile</Label>
              {/* Settings > Models is an admin route: a non-admin would land on Appearance. */}
              {isAdmin ? (
                <Link
                  to="/settings/models"
                  className="text-xs leading-none text-muted-foreground hover:text-foreground hover:underline"
                >
                  Manage profiles
                </Link>
              ) : null}
            </div>
            <Select
              value={modelProfile || NO_MODEL_PROFILE}
              onValueChange={(value) => setModelProfile(value === NO_MODEL_PROFILE ? "" : value)}
            >
              <SelectTrigger id="model-profile" className="w-full" aria-label="Model profile">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_MODEL_PROFILE}>None (set model below)</SelectItem>
                {modelProfiles.map((profile) => (
                  <SelectItem key={profile.id} value={profile.name}>
                    {profile.name}
                  </SelectItem>
                ))}
                {modelProfileActive && !selectedModelProfile ? (
                  <SelectItem value={modelProfile}>{modelProfile}</SelectItem>
                ) : null}
              </SelectContent>
            </Select>
            {modelProfileActive ? (
              <ModelProfileCheckSummary
                loading={modelProfileCheckable && modelProfileCheckQuery.isLoading}
                error={modelProfileCheckable && modelProfileCheckQuery.isError}
                checkable={modelProfileCheckable}
                failures={modelProfileFailures}
                notes={modelProfileNotes}
              />
            ) : null}
          </div>
        ) : modelSelectionEnabled ? (
          modelField
        ) : null}
      </div>

      {claudeBridgeConflict ? (
        <AlertCallout tone="warning" icon={AlertTriangle}>
          Claude SDK conflicts with the Claude Bridge configuration visible to this API. Choose
          Claude CLI, or disable Bridge.
        </AlertCallout>
      ) : null}

      {showModelProfile ? modelField : null}

      {acpSelected ? (
        <div className="space-y-3 rounded-md border border-border p-3">
          {!acpGate.supported ? (
            <AlertCallout tone="info" icon={ArrowUpCircle}>
              <p className="text-muted-foreground">
                ACP target configuration requires API{" "}
                <span className="font-mono">≥ {ACP_RUNTIME_EDIT_MIN_VERSION}</span>.
              </p>
            </AlertCallout>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>ACP preset</Label>
              <Select value={acpTarget} onValueChange={(value) => setAcpTarget(value as AcpTarget)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ACP_TARGET_CATALOG.map((target) => (
                    <SelectItem key={target.id} value={target.id}>
                      {target.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Model</Label>
              <ModelCombobox
                value={model}
                onChange={setModel}
                groups={acpModelGroups}
                selected={acpModelOption}
                placeholder="Use target default"
                creatable
              />
              <p className="text-xs text-muted-foreground">
                Choose a known model or enter any model ID. Applied through ACP when the target
                advertises a model option, with the preset fallback otherwise.
              </p>
            </div>
          </div>

          {acpTarget === "custom" ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="acp-command">Command</Label>
                <Input
                  id="acp-command"
                  value={acpCommand}
                  onChange={(event) => setAcpCommand(event.target.value)}
                  placeholder="path/to/acp-agent"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="acp-args">Arguments</Label>
                <Textarea
                  id="acp-args"
                  value={acpArgs}
                  onChange={(event) => setAcpArgs(event.target.value)}
                  placeholder={"One argument per line"}
                  className="min-h-24 font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="acp-env-keys">Environment keys</Label>
                <Textarea
                  id="acp-env-keys"
                  value={acpEnvKeys}
                  onChange={(event) => setAcpEnvKeys(event.target.value)}
                  placeholder={"One config or environment key per line"}
                  className="min-h-24 font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="acp-model-env-key">Model fallback environment key</Label>
                <Input
                  id="acp-model-env-key"
                  value={acpModelEnvKey}
                  onChange={(event) => setAcpModelEnvKey(event.target.value)}
                  placeholder="Optional"
                  className="font-mono"
                />
              </div>
            </div>
          ) : null}

          <AcpAdvertisedOptions options={agent.credStatus?.acp?.configOptions} />
        </div>
      ) : null}

      {modelSelectionEnabled ? (
        <div className="space-y-1.5">
          <Label>Reasoning effort</Label>
          <ReasoningEffortToggle
            value={shownEffort}
            onChange={setEffort}
            levels={effortLevels}
            modelLabel={modelOption?.label ?? null}
            disabled={modelProfileActive}
          />
          {effortLevels.length === 0 && !modelProfileActive ? (
            <p className="text-xs text-muted-foreground">
              {model.trim()
                ? "No reasoning effort applies to this model: the catalog does not list it, or it does not reason."
                : "Pick a model to set a reasoning effort."}
            </p>
          ) : null}
        </div>
      ) : null}

      {devinSelected ? (
        <AlertCallout tone={missingDevinKeys.length > 0 ? "warning" : "info"} icon={Info}>
          <p className="text-muted-foreground">
            Devin runs in Cognition&apos;s cloud. The worker needs <code>DEVIN_API_KEY</code> and{" "}
            <code>DEVIN_ORG_ID</code>; model and effort settings do not apply.
            {missingDevinKeys.length > 0
              ? ` Not set in swarm config: ${missingDevinKeys.join(", ")}.`
              : null}
          </p>
        </AlertCallout>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        {modelSelectionEnabled ? (
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <Switch
              checked={customMode}
              onCheckedChange={setCustomMode}
              disabled={modelProfileActive}
            />
            Allow unsupported/custom model
          </label>
        ) : null}
        <Button
          onClick={save}
          disabled={
            updateRuntime.isPending ||
            setHarnessProvider.isPending ||
            claudeRuntimeUnavailable ||
            claudeBridgeConflict ||
            (acpSelected && !acpGate.supported) ||
            (modelRequired && !model.trim()) ||
            disabledChoice ||
            modelProfileFails ||
            (acpSelected && acpTarget === "custom" && !acpCommand.trim())
          }
        >
          <Save className="h-4 w-4" />
          Save
        </Button>
      </div>

      {disabledChoice ? (
        <p className="flex items-center gap-1.5 text-xs text-status-warning-strong">
          <AlertTriangle className="h-3.5 w-3.5" />
          This model requires a missing provider key. Enable custom mode to save it anyway.
        </p>
      ) : null}

      <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
        <span className="flex min-w-0 items-center gap-1.5">
          Configured:{" "}
          {shownConfiguredModel ? (
            <ModelEffortLabel
              model={shownConfiguredModel}
              effort={modelSelectionEnabled ? shownEffort || null : null}
              catalog={liveCatalog ?? undefined}
              className="text-foreground"
              title={shownConfiguredModel}
            />
          ) : (
            <code>unset</code>
          )}
        </span>
        <span className="flex min-w-0 items-center gap-1.5">
          Last used:{" "}
          {latestModel?.model ? (
            <ModelEffortLabel
              model={latestModel.model}
              effort={latestModel.reasoningEffort}
              catalog={liveCatalog ?? undefined}
              className="text-foreground"
              title={latestModel.model}
            />
          ) : (
            <code>not reported</code>
          )}
        </span>
      </div>

      {!devinSelected && (modelOption?.cost || modelOption?.status || modelOption?.releaseDate) ? (
        <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
          <ModelStatusBadge status={modelOption.status} />
          {modelOption.cost ? (
            <span>
              <span className="font-mono tabular-nums">
                {formatCost(modelOption.cost.input) ?? "?"} in /{" "}
                {formatCost(modelOption.cost.output) ?? "?"} out
              </span>{" "}
              per 1M tokens
              {formatCacheRates(modelOption.cost)
                ? ` · cache ${formatCacheRates(modelOption.cost)}`
                : ""}
              {modelOption.contextWindow
                ? ` · ${formatContext(modelOption.contextWindow)} context`
                : ""}
              {modelOption.releaseDate ? ` · released ${modelOption.releaseDate}` : ""}. Prices from{" "}
              <code>models.dev</code>{" "}
              {catalogQuery.data?.source === "live" ? "live catalog" : "snapshot"} — verify against
              provider billing.
            </span>
          ) : (
            <span>Released {modelOption.releaseDate}.</span>
          )}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The profile check under the picker: failing rows block Save, warnings and
 * unverified rows are notes.
 */
function ModelProfileCheckSummary({
  loading,
  error,
  checkable,
  failures,
  notes,
}: {
  loading: boolean;
  error: boolean;
  checkable: boolean;
  failures: ModelProfileCheckRow[];
  notes: ModelProfileCheckRow[];
}) {
  if (!checkable) {
    return (
      <p className="text-xs text-muted-foreground">
        Checked against the new harness when you save.
      </p>
    );
  }
  if (loading) return <p className="text-xs text-muted-foreground">Checking the profile...</p>;
  if (error) {
    return (
      <p className="text-xs text-muted-foreground">
        Could not check the profile. Save checks it again.
      </p>
    );
  }
  return (
    <>
      {failures.length > 0 ? (
        <AlertCallout tone="error" icon={AlertTriangle}>
          <p className="font-medium text-foreground">This agent cannot run the profile</p>
          {failures.map((row) => (
            <p key={row.check} className="text-muted-foreground">
              {modelProfileCheckLine(row)}
            </p>
          ))}
        </AlertCallout>
      ) : null}
      {notes.map((row) => (
        <p key={row.check} className="text-xs text-muted-foreground">
          {modelProfileCheckLine(row)}
        </p>
      ))}
    </>
  );
}

function AcpAdvertisedOptions({ options }: { options: AcpSessionConfigOption[] | undefined }) {
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <div>
        <p className="text-sm font-medium">Advertised options</p>
        <p className="text-xs text-muted-foreground">
          Options reported by the most recent ACP session.
        </p>
      </div>
      {options === undefined ? (
        <p className="text-xs text-muted-foreground">Not reported yet.</p>
      ) : options.length === 0 ? (
        <p className="text-xs text-muted-foreground">This target advertised no options.</p>
      ) : (
        <div className="space-y-2">
          {options.map((option) => {
            const choices =
              option.type === "select"
                ? option.options.flatMap((entry) =>
                    "group" in entry ? entry.options.map((item) => item.name) : [entry.name],
                  )
                : [];
            return (
              <div key={option.id} className="rounded-md bg-muted/40 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{option.name}</span>
                  <code>{String(option.currentValue)}</code>
                </div>
                <p className="mt-0.5 text-muted-foreground">
                  <code>{option.id}</code> · {option.category ?? option.type}
                </p>
                {option.description ? (
                  <p className="mt-1 text-muted-foreground">{option.description}</p>
                ) : null}
                {choices.length > 0 ? (
                  <p className="mt-1 text-muted-foreground">Available: {choices.join(", ")}</p>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface ReasoningEffortToggleProps {
  value: EffortValue;
  onChange: (next: EffortValue) => void;
  /** The levels the harness accepts for the selected model. Every other level is unavailable. */
  levels: ReadonlyArray<ReasoningEffortLevel>;
  modelLabel: string | null;
  /** Read-only: a model profile sets the effort. */
  disabled?: boolean;
}

function ReasoningEffortSegment({
  active,
  disabled,
  onClick,
  bordered,
  icon,
  label,
  description,
}: {
  active: boolean;
  disabled: boolean;
  onClick: () => void;
  bordered: boolean;
  icon: ReactNode;
  label: string;
  description: string;
}) {
  const segment = (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-9 shrink-0 items-center gap-1.5 px-3 text-xs font-medium whitespace-nowrap transition-colors",
        bordered && "border-l border-border",
        active
          ? "bg-primary text-primary-foreground"
          : "bg-transparent text-foreground hover:bg-accent",
        disabled && "cursor-not-allowed opacity-40 hover:bg-transparent",
      )}
    >
      {icon}
      {label}
    </button>
  );

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span>{segment}</span>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-64">
        <span className="font-medium">{label}</span> — {description}
      </TooltipContent>
    </Tooltip>
  );
}

function ReasoningEffortToggle({
  value,
  onChange,
  levels,
  modelLabel,
  disabled = false,
}: ReasoningEffortToggleProps) {
  return (
    // Seven segments are wider than a phone: the strip scrolls inside its own
    // border instead of spilling out of the card.
    <div className="inline-flex w-fit max-w-full overflow-x-auto overflow-y-hidden rounded-md border border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <ReasoningEffortSegment
        active={value === ""}
        disabled={disabled}
        onClick={() => onChange("")}
        bordered={false}
        icon={<ReasoningEffortIcon level={undefined} />}
        label={AUTO_LABEL}
        description={AUTO_DESCRIPTION}
      />
      {REASONING_EFFORT_LEVELS.map((level) => {
        const supported = levels.includes(level);
        const active = value === level;

        if (supported) {
          return (
            <ReasoningEffortSegment
              key={level}
              active={active}
              disabled={disabled}
              onClick={() => onChange(active ? "" : level)}
              bordered
              icon={<ReasoningEffortIcon level={level} />}
              label={REASONING_EFFORT_LABEL[level]}
              description={REASONING_EFFORT_DESCRIPTION[level]}
            />
          );
        }

        const suggestion = nearestReasoningLevel(level, levels);
        const unsupportedReason = `${modelLabel ?? "This model"} doesn't support "${REASONING_EFFORT_LABEL[level]}"${
          suggestion ? ` — use "${REASONING_EFFORT_LABEL[suggestion]}" instead.` : "."
        }`;
        return (
          <ReasoningEffortSegment
            key={level}
            active={false}
            disabled={true}
            onClick={() => {}}
            bordered
            icon={<ReasoningEffortIcon level={level} />}
            label={REASONING_EFFORT_LABEL[level]}
            description={unsupportedReason}
          />
        );
      })}
    </div>
  );
}

function UnsupportedApiNotice({
  agent,
  modelOption,
  configuredModel: configured,
  currentVersion,
  requiredVersion,
}: {
  agent: Agent;
  modelOption: ModelOption | null;
  configuredModel: string;
  currentVersion: string | null;
  requiredVersion: string;
}) {
  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2 rounded-md border border-status-info/30 bg-status-info/5 p-3 text-xs">
        <ArrowUpCircle className="mt-0.5 h-4 w-4 shrink-0 text-status-info-strong" />
        <div className="space-y-1">
          <p className="font-medium text-foreground">Runtime editor disabled</p>
          <p className="text-muted-foreground">
            Editing harness/model requires API{" "}
            <span className="font-mono">≥ {requiredVersion}</span>. This swarm is running{" "}
            {currentVersion ? (
              <span className="font-mono">v{currentVersion}</span>
            ) : (
              <span className="italic">an unknown version</span>
            )}
            . Showing current settings read-only.
          </p>
        </div>
      </div>
      <ReadOnlyRuntimeSummary
        agent={agent}
        modelOption={modelOption}
        configuredModel={configured}
      />
    </div>
  );
}

/**
 * The editor only knows the local harnesses. Any other harness (e.g. dsh) would
 * otherwise render as "Claude", and saving would switch the agent to Claude.
 */
function UnsupportedHarnessNotice({
  agent,
  configuredModel,
}: {
  agent: Agent;
  configuredModel: string;
}) {
  const label = HARNESS_LABEL[agent.harnessProvider ?? ""] ?? agent.harnessProvider;
  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2 rounded-md border border-status-info/30 bg-status-info/5 p-3 text-xs">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-status-info-strong" />
        <div className="space-y-1">
          <p className="font-medium text-foreground">Runtime editor unavailable</p>
          <p className="text-muted-foreground">
            The dashboard cannot edit the {label} harness yet. Showing current settings read-only.
          </p>
        </div>
      </div>
      <ReadOnlyRuntimeSummary agent={agent} modelOption={null} configuredModel={configuredModel} />
    </div>
  );
}

function ReadOnlyRuntimeSummary({
  agent,
  modelOption,
  configuredModel: configured,
}: {
  agent: Agent;
  modelOption: ModelOption | null;
  configuredModel: string;
}) {
  const provider = agent.harnessProvider;
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
      <span className="flex items-center gap-2">
        <span className="text-muted-foreground">Harness:</span>
        <HarnessIcon harness={provider} className="h-4 w-4" />
        <span>{(provider && HARNESS_LABEL[provider]) ?? provider ?? "unknown"}</span>
      </span>
      <span className="flex items-center gap-2">
        <span className="text-muted-foreground">Model:</span>
        {modelOption ? (
          <ProviderIcon provider={modelOption.providerId} className="h-4 w-4" />
        ) : null}
        <span>{modelOption ? modelOption.label : configured || "unset"}</span>
      </span>
    </div>
  );
}
