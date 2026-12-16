import { ExternalLink, Info, MoreHorizontal, Plug } from "lucide-react";
import { type ComponentType, useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { useChatSdkStatus } from "@/api/hooks/use-chat-sdk";
import {
  useConfigs,
  useDeleteConfigsBatch,
  useUpsertConfigsBatch,
} from "@/api/hooks/use-config-api";
import {
  type EnvPresenceMap,
  useEnvPresence,
  useReloadConfig,
} from "@/api/hooks/use-integrations-meta";
import { usePoolKeysSupport } from "@/api/hooks/use-pool-keys-support";
import { useSigNozConnection } from "@/api/hooks/use-signoz";
import { useInstallRemoteSkill } from "@/api/hooks/use-skills";
import type { SwarmConfig } from "@/api/types";
import { ChannelStatusChip } from "@/components/integrations/channel-status-chip";
import { FieldRenderer } from "@/components/integrations/field-renderer";
import { IntegrationLogo } from "@/components/integrations/integration-card";
import { IntegrationStatusBadge } from "@/components/integrations/integration-status-badge";
import { RecommendedSkillsSection } from "@/components/integrations/required-skills-section";
import { SPECIAL_FLOWS } from "@/components/integrations/special-flows";
import { BrandLogo } from "@/components/shared/brand-logo";
import { EmptyState } from "@/components/shared/empty-state";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DetailPageBody } from "@/components/ui/detail-page-layout";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PageHeader } from "@/components/ui/page-header";
import { adapterChannelState, CHANNEL_DEFS } from "@/lib/channel-cards";
import { CHAT_SDK_ADAPTER_DEFS } from "@/lib/chat-sdk-fields";
import {
  buildInitialState,
  computeDirtyEntries,
  type DirtyField,
  type DirtyState,
  reconcileWithStored,
  SECRET_MASK_SENTINEL,
} from "@/lib/integration-form-state";
import {
  connectPageHref,
  connectPageTitle,
  getIntegrationFields,
  getPresenceKeys,
  INTEGRATIONS,
  type IntegrationConfigGroup,
  type IntegrationDef,
  type IntegrationField,
} from "@/lib/integrations-catalog";
import { deriveIntegrationStatus, findConfigForKey } from "@/lib/integrations-status";
import { cn } from "@/lib/utils";
import { BitbucketPane, GitHubPane, GitLabPane } from "@/pages/setup/steps/integrations/git-panes";
import { SlackPane } from "@/pages/setup/steps/integrations/slack-pane";
import type { PaneProps } from "@/pages/setup/steps/integrations/use-config-form";

/**
 * The numbered setup guide `/setup` shows for these integrations (create the
 * app, then paste the tokens). It saves as you type, like `/setup`.
 */
const SETUP_GUIDES: Record<string, ComponentType<PaneProps>> = {
  slack: SlackPane,
  github: GitHubPane,
  gitlab: GitLabPane,
  bitbucket: BitbucketPane,
};

export default function IntegrationDetailPage() {
  const { id } = useParams<{ id: string }>();
  const def = useMemo(() => INTEGRATIONS.find((i) => i.id === id), [id]);

  const { data: configs, isLoading } = useConfigs({ scope: "global" });
  const upsertBatch = useUpsertConfigsBatch();
  const deleteBatch = useDeleteConfigsBatch();
  const reloadConfig = useReloadConfig();

  const envPresenceKeys = useMemo(() => {
    if (!def) return [];
    return getPresenceKeys(def);
  }, [def]);
  const { data: envPresence, dataUpdatedAt: envPresenceRevision } = useEnvPresence(envPresenceKeys);

  // Compute initial state only when configs/def land. We intentionally keep
  // local form state keyed by the catalog def id so navigating between
  // integrations resets cleanly via the `key` prop trick (see below).
  const initialState = useMemo(
    () => (def && configs ? buildInitialState(def, configs) : {}),
    [def, configs],
  );

  if (isLoading || !configs) return <PageSkeleton />;

  if (!def) {
    return (
      <div className="flex flex-col flex-1 min-h-0 gap-4">
        <EmptyState
          icon={Plug}
          title="Integration not found"
          description={`No integration matches "${id ?? ""}".`}
          action={
            <Button asChild size="sm" variant="outline">
              <Link to="/integrations/tools">← Back to Connect</Link>
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <IntegrationDetailInner
      key={def.id}
      def={def}
      configs={configs}
      initialState={initialState}
      upsertBatch={upsertBatch}
      deleteBatch={deleteBatch}
      reloadConfig={reloadConfig}
      envPresence={envPresence ?? {}}
      envPresenceRevision={envPresenceRevision}
    />
  );
}

interface InnerProps {
  def: IntegrationDef;
  configs: SwarmConfig[];
  initialState: DirtyState;
  upsertBatch: ReturnType<typeof useUpsertConfigsBatch>;
  deleteBatch: ReturnType<typeof useDeleteConfigsBatch>;
  reloadConfig: ReturnType<typeof useReloadConfig>;
  envPresence: EnvPresenceMap;
  envPresenceRevision: number;
}

function IntegrationDetailInner({
  def,
  configs,
  initialState,
  upsertBatch,
  deleteBatch,
  reloadConfig,
  envPresence,
  envPresenceRevision,
}: InnerProps) {
  const logo = <IntegrationLogo def={def} className="size-6" />;
  const chatSdkStatus = useChatSdkStatus({ enabled: def.id === "chat-sdk", poll: false });
  const signoz = useSigNozConnection(def.id === "signoz");
  const status = deriveIntegrationStatus(def, configs, envPresence, {
    chatSdkEnabled: chatSdkStatus.data?.enabled,
    signoz: signoz.status,
  });
  // `?adapter=` (from Connect › Channels): one Chat SDK adapter, with its own header.
  const [searchParams] = useSearchParams();
  const adapterParam = searchParams.get("adapter");
  const adapter =
    def.id === "chat-sdk"
      ? CHAT_SDK_ADAPTER_DEFS.find((candidate) => candidate.name === adapterParam)?.name
      : undefined;
  const channel = adapter ? CHANNEL_DEFS.find((c) => c.adapter === adapter) : undefined;
  const allFields = useMemo(() => getIntegrationFields(def), [def]);

  const [state, setState] = useState<DirtyState>(initialState);
  // Stored values change under the form when another editor saves the same
  // keys (the Memory probe). Untouched fields follow them; edits are kept.
  const [baseline, setBaseline] = useState<DirtyState>(initialState);
  if (baseline !== initialState) {
    setBaseline(initialState);
    setState((prev) => reconcileWithStored(prev, baseline, initialState));
  }
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const installRemoteSkill = useInstallRemoteSkill();

  function updateField(key: string, patch: Partial<DirtyField>) {
    setState((prev) => ({
      ...prev,
      [key]: { ...(prev[key] ?? { value: "" }), ...patch },
    }));
  }

  // An older API has no pool-keys route: its pool fields save with the page.
  const poolLists = usePoolKeysSupport() !== "legacy";
  const dirtyEntries = computeDirtyEntries(allFields, state, configs, { poolLists });
  const hasDirty = dirtyEntries.length > 0;

  const handleSave = useCallback(async () => {
    if (!hasDirty) return;
    const saveResult = await upsertBatch.mutateAsync(dirtyEntries);
    if (saveResult.failureCount > 0) return; // upsertBatch already surfaced the error toast

    const savedWriteOnlyKeys = new Set(
      allFields
        .filter((field) => field.writeOnly)
        .map((field) => field.key)
        .filter((key) => dirtyEntries.some((entry) => entry.key === key)),
    );
    if (savedWriteOnlyKeys.size > 0) {
      setState((previous) => ({
        ...previous,
        ...Object.fromEntries(
          [...savedWriteOnlyKeys].map((key) => [
            key,
            { value: SECRET_MASK_SENTINEL, markedForReplace: false },
          ]),
        ),
      }));
    }

    // Auto-install skills flagged installOnSetup so operators don't need a
    // separate visit to /settings/skills after configuring the integration.
    const autoInstallSkills =
      def.recommendedSkills?.filter(
        (s) => s.installOnSetup && s.source === "template" && s.templateRepo,
      ) ?? [];
    await Promise.allSettled(
      autoInstallSkills.map((s) =>
        installRemoteSkill
          .mutateAsync({ sourceRepo: s.templateRepo!, sourcePath: s.templatePath })
          .then(() => {
            toast.success(`Skill "${s.name}" installed automatically.`);
          })
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : "install failed";
            // Silently skip if already installed; surface other errors.
            if (!msg.includes("already") && !msg.includes("exist")) {
              toast.error(`Auto-install of "${s.name}" failed: ${msg}`);
            }
          }),
      ),
    );

    try {
      const reload = await reloadConfig.mutateAsync();
      const summary =
        reload.integrationsReinitialized.length > 0
          ? `Applied live to: ${reload.integrationsReinitialized.join(", ")}`
          : "Applied live (no integration re-init needed)";
      toast.success(summary);
    } catch {
      // reload hook surfaces its own error toast
    }
  }, [hasDirty, dirtyEntries, upsertBatch, reloadConfig, def, installRemoteSkill, allFields]);

  // Cmd/Ctrl+S = Save. We intentionally let it fire even when focus is inside
  // a textarea (private keys, etc.): users expect cmd+S universally and can
  // always fall back to the Save button if that shortcut is captured.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const isSaveShortcut = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s";
      if (!isSaveShortcut) return;
      if (upsertBatch.isPending || reloadConfig.isPending) return;
      if (!hasDirty) return;
      e.preventDefault();
      void handleSave();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasDirty, upsertBatch.isPending, reloadConfig.isPending, handleSave]);

  function handleToggleDisable() {
    if (!def.disableKey) return;
    const current = findConfigForKey(configs, def.disableKey);
    const currentlyDisabled =
      !!current && ["true", "1", "yes"].includes(current.value.trim().toLowerCase());
    const nextValue = currentlyDisabled ? "false" : "true";
    upsertBatch.mutate([
      {
        key: def.disableKey,
        value: nextValue,
        isSecret: false,
        scope: "global",
      },
    ]);
  }

  function handleReset() {
    const keys = allFields.filter((f) => !f.writeOnly).map((f) => f.key);
    if (def.disableKey) keys.push(def.disableKey);
    deleteBatch.mutate({ configs, keys });
    setConfirmResetOpen(false);
  }

  async function handleClearField(key: string) {
    const row = configs.find((c) => c.scope === "global" && c.key === key);
    if (!row) return;
    await deleteBatch.mutateAsync({ configs, keys: [key] });
    try {
      await reloadConfig.mutateAsync();
    } catch {
      // reload hook surfaces its own error toast
    }
    // Reset local state for the field so the UI doesn't hold a stale value.
    setState((prev) => ({ ...prev, [key]: { value: "" } }));
  }

  const disableCfg = def.disableKey ? findConfigForKey(configs, def.disableKey) : undefined;
  const isDisabled =
    !!disableCfg && ["true", "1", "yes"].includes(disableCfg.value.trim().toLowerCase());

  const specialFlow = def.specialFlow ? SPECIAL_FLOWS[def.specialFlow] : undefined;
  const genericFields = specialFlow?.genericFields ?? "shown";
  const isReplaced = genericFields === "replaced";
  const allAdvanced = genericFields === "advanced";

  const requiredFields = allAdvanced
    ? []
    : allFields.filter((f) => f.required === true || (f.advanced !== true && !f.required));
  const advancedFields = allAdvanced ? allFields : allFields.filter((f) => f.advanced === true);
  const hasConfigGroups = (def.configGroups?.length ?? 0) > 0;

  const isGithub = def.id === "github";
  const SetupGuide = SETUP_GUIDES[def.id];

  const formBody = (
    <>
      {isReplaced ? null : allFields.length === 0 ? (
        <EmptyState
          icon={Plug}
          title="No configurable fields"
          description="This integration has no key/value fields. See the docs for the required setup steps."
        />
      ) : hasConfigGroups ? (
        <ConfigGroupSections
          groups={def.configGroups ?? []}
          state={state}
          configs={configs}
          envPresence={envPresence}
          onUpdate={updateField}
          onClearField={handleClearField}
        />
      ) : (
        <div className="space-y-6">
          {isGithub && (
            <p className="flex items-start gap-2 text-xs text-muted-foreground">
              <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                PAT mode is the default. For GitHub App mode (recommended in production), open{" "}
                <em>Advanced</em>.
              </span>
            </p>
          )}

          {requiredFields.length > 0 && (
            <FieldGroup
              title="Required"
              fields={requiredFields}
              state={state}
              configs={configs}
              envPresence={envPresence}
              onUpdate={updateField}
              onClearField={handleClearField}
            />
          )}

          {advancedFields.length > 0 && (
            <details className="border border-border rounded-md">
              <summary className="cursor-pointer px-4 py-2 text-sm font-medium select-none">
                Advanced ({advancedFields.length})
              </summary>
              <div className="px-4 pb-4 pt-2">
                <FieldGroup
                  title=""
                  fields={advancedFields}
                  state={state}
                  configs={configs}
                  envPresence={envPresence}
                  onUpdate={updateField}
                  onClearField={handleClearField}
                  bare
                />
              </div>
            </details>
          )}

          {def.recommendedSkills && def.recommendedSkills.length > 0 && (
            <RecommendedSkillsSection recommendedSkills={def.recommendedSkills} />
          )}
        </div>
      )}
    </>
  );

  return (
    // The page owns its scroll: on lg the main column does not scroll.
    <div className="flex flex-col flex-1 min-h-0 gap-6 overflow-y-auto">
      {/* Header */}
      <div className="flex flex-col gap-2">
        <Button asChild size="sm" variant="ghost" className="self-start text-muted-foreground">
          <Link to={connectPageHref(def)}>← All {connectPageTitle(def.category)}</Link>
        </Button>
        <PageHeader
          title={
            /* Integration name lives in the breadcrumb. Logo + blurb here. */
            <div className="flex items-center gap-3 min-w-0">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-muted/50 shrink-0">
                {channel?.logoSrc ? (
                  <BrandLogo src={channel.logoSrc} className="size-6 text-foreground" />
                ) : (
                  logo
                )}
              </div>
              {/* Two lines below lg so the first field stays near the top of a phone screen. */}
              <p className="min-w-0 text-sm text-muted-foreground max-lg:line-clamp-2">
                {channel ? `${channel.name}: ${channel.description}` : def.description}
              </p>
            </div>
          }
          action={
            <div className="flex items-center gap-2">
              {adapter ? (
                <ChannelStatusChip chip={adapterChannelState(chatSdkStatus.data, adapter).chip} />
              ) : (
                <IntegrationStatusBadge status={status} />
              )}
              {def.docsUrl ? (
                <Button asChild size="sm" variant="outline">
                  <a href={def.docsUrl} target="_blank" rel="noopener noreferrer">
                    Docs
                    <ExternalLink aria-hidden />
                  </a>
                </Button>
              ) : null}
            </div>
          }
        />
      </div>

      <DetailPageBody
        main={
          <div className="flex flex-col gap-6">
            {/* Action bar, hidden when a special flow replaces the generic form. */}
            {/* Below lg the bar moves under the form and sticks to the bottom; Disable and Reset go into a "…" menu. */}
            {!isReplaced && (
              <div className="flex flex-wrap items-center gap-2 border border-border rounded-md p-3 bg-muted/20 max-lg:order-last max-lg:sticky max-lg:bottom-0 max-lg:z-10 max-lg:flex-nowrap max-lg:bg-background/95 max-lg:backdrop-blur max-lg:shadow-sm max-lg:p-2">
                <Button
                  onClick={handleSave}
                  disabled={!hasDirty || upsertBatch.isPending}
                  className="bg-primary hover:bg-primary/90 max-lg:flex-1"
                  size="sm"
                >
                  {upsertBatch.isPending
                    ? "Saving..."
                    : hasDirty
                      ? `Save ${dirtyEntries.length} change${dirtyEntries.length === 1 ? "" : "s"}`
                      : "Save changes"}
                </Button>

                {def.disableKey && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleToggleDisable}
                    disabled={upsertBatch.isPending}
                    className="max-lg:hidden"
                  >
                    {isDisabled ? "Enable" : "Disable"} {def.name}
                  </Button>
                )}

                <div className="flex-1 max-lg:hidden" />

                <Button
                  type="button"
                  variant="destructive-outline"
                  size="sm"
                  onClick={() => setConfirmResetOpen(true)}
                  disabled={deleteBatch.isPending}
                  className="max-lg:hidden"
                >
                  Reset integration
                </Button>

                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      className="h-8 w-8 shrink-0 lg:hidden"
                      aria-label={`More ${def.name} actions`}
                    >
                      <MoreHorizontal className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" side="top">
                    {def.disableKey && (
                      <DropdownMenuItem
                        onSelect={handleToggleDisable}
                        disabled={upsertBatch.isPending}
                      >
                        {isDisabled ? "Enable" : "Disable"} {def.name}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      variant="destructive"
                      onSelect={() => setConfirmResetOpen(true)}
                      disabled={deleteBatch.isPending}
                    >
                      Reset integration
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}

            {/* The step-by-step guide, ABOVE the generic form. */}
            {SetupGuide ? (
              <section className="space-y-3 rounded-md border border-border bg-card p-4">
                <h2 className="text-sm font-semibold">Setup steps</h2>
                <SetupGuide
                  configs={configs}
                  presence={envPresence}
                  connected={status === "configured"}
                />
              </section>
            ) : null}

            {/* Special flow (OAuth card, CLI explainer, embeddings form), ABOVE the generic form. */}
            {specialFlow && (
              <specialFlow.Section
                def={def}
                configs={configs}
                envPresence={envPresence}
                envPresenceRevision={envPresenceRevision}
                adapter={adapter}
              />
            )}

            {/* Body: behind "All settings" when the guide above covers the setup. */}
            {SetupGuide ? (
              <details className="rounded-md border border-border">
                <summary className="cursor-pointer select-none px-4 py-2 text-sm font-medium">
                  All settings
                </summary>
                <div className="px-4 pb-4 pt-2">{formBody}</div>
              </details>
            ) : (
              formBody
            )}
          </div>
        }
      />

      {/* Reset confirm dialog */}
      <AlertDialog open={confirmResetOpen} onOpenChange={setConfirmResetOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset {def.name} integration?</AlertDialogTitle>
            <AlertDialogDescription>
              This deletes every dashboard-managed configuration key for this integration
              {def.disableKey ? ` (including ${def.disableKey})` : ""}. You'll be able to
              reconfigure them from scratch. API-managed write-only credentials are preserved.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={handleReset}>
              Reset
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

interface FieldGroupProps {
  title: string;
  fields: IntegrationField[];
  state: DirtyState;
  configs: SwarmConfig[];
  envPresence: EnvPresenceMap;
  onUpdate: (key: string, patch: Partial<DirtyField>) => void;
  onClearField: (key: string) => void;
  bare?: boolean;
}

interface ConfigGroupSectionsProps {
  groups: IntegrationConfigGroup[];
  state: DirtyState;
  configs: SwarmConfig[];
  envPresence: EnvPresenceMap;
  onUpdate: (key: string, patch: Partial<DirtyField>) => void;
  onClearField: (key: string) => void;
}

function ConfigGroupSections({
  groups,
  state,
  configs,
  envPresence,
  onUpdate,
  onClearField,
}: ConfigGroupSectionsProps) {
  return (
    <div className="space-y-5">
      {groups.map((group) => {
        const requiredFields = group.fields.filter((f) => f.required === true);
        const optionalFields = group.fields.filter(
          (f) => f.required !== true && f.advanced !== true,
        );
        const advancedFields = group.fields.filter((f) => f.advanced === true);

        return (
          <section
            key={group.id}
            className="space-y-4 rounded-md border border-border bg-muted/10 p-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <h2 className="text-sm font-semibold">{group.title}</h2>
                {group.description && (
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {group.description}
                  </p>
                )}
              </div>
              {group.docsUrl && (
                <Button asChild size="sm" variant="outline" className="gap-1 shrink-0">
                  <a href={group.docsUrl} target="_blank" rel="noreferrer">
                    Docs <ExternalLink className="h-3 w-3" />
                  </a>
                </Button>
              )}
            </div>

            {requiredFields.length > 0 && (
              <FieldGroup
                title="Required"
                fields={requiredFields}
                state={state}
                configs={configs}
                envPresence={envPresence}
                onUpdate={onUpdate}
                onClearField={onClearField}
              />
            )}

            {optionalFields.length > 0 && (
              <FieldGroup
                title="Optional"
                fields={optionalFields}
                state={state}
                configs={configs}
                envPresence={envPresence}
                onUpdate={onUpdate}
                onClearField={onClearField}
              />
            )}

            {advancedFields.length > 0 && (
              <details className="rounded-md border border-border bg-background/60">
                <summary className="cursor-pointer px-4 py-2 text-sm font-medium select-none">
                  Advanced ({advancedFields.length})
                </summary>
                <div className="px-4 pb-4 pt-2">
                  <FieldGroup
                    title=""
                    fields={advancedFields}
                    state={state}
                    configs={configs}
                    envPresence={envPresence}
                    onUpdate={onUpdate}
                    onClearField={onClearField}
                    bare
                  />
                </div>
              </details>
            )}
          </section>
        );
      })}
    </div>
  );
}

function FieldGroup({
  title,
  fields,
  state,
  configs,
  envPresence,
  onUpdate,
  onClearField,
  bare,
}: FieldGroupProps) {
  const poolLists = usePoolKeysSupport() !== "legacy";
  const content = (
    <div className="grid gap-x-6 gap-y-5 lg:grid-cols-2">
      {fields.map((f) => {
        const existing = findConfigForKey(configs, f.key);
        const current = state[f.key] ?? { value: "" };
        // Multi-line values and key pools need the full width.
        const wide = f.type === "textarea" || f.credentialPool === true;
        return (
          <div key={f.key} className={cn("min-w-0", wide && "lg:col-span-2")}>
            <FieldRenderer
              field={f}
              existingConfig={existing}
              inEnv={!!envPresence[f.key]}
              value={current.value}
              markedForReplace={!!current.markedForReplace}
              onChange={(v) => onUpdate(f.key, { value: v })}
              onMarkForReplace={() => onUpdate(f.key, { value: "", markedForReplace: true })}
              onUnmarkForReplace={() =>
                onUpdate(f.key, { value: SECRET_MASK_SENTINEL, markedForReplace: false })
              }
              // A pool field removes its keys one at a time in its own list.
              onClearExisting={
                existing && !(f.credentialPool && poolLists) ? () => onClearField(f.key) : undefined
              }
            />
          </div>
        );
      })}
    </div>
  );

  if (bare) return content;

  return (
    <section className="space-y-3">
      {title && (
        <h2 className="text-sm font-semibold uppercase text-muted-foreground tracking-wide">
          {title}
        </h2>
      )}
      {content}
    </section>
  );
}
