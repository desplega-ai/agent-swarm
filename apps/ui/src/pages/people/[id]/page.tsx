import { ArrowLeft, Minus, Plus, Trash2, UserRound, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { useApiVersion } from "@/api/hooks/use-stats";
import { useUpdateUser, useUser } from "@/api/hooks/use-users";
import type { MediaIcon, User, UserCommsPrefs } from "@/api/types";
import { MediaIconField } from "@/components/shared/media-icon-field";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { UserAvatar } from "@/components/shared/user-avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  DangerZone,
  DetailPageBody,
  DetailPageRail,
  QuickStat,
  QuickStats,
} from "@/components/ui/detail-page-layout";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useRolesGate } from "@/hooks/use-roles-gate";
import { formatRelative } from "@/lib/relative-time";
import { useGrantsState, useIsAdmin } from "@/lib/use-can";
import { titleEdit, titleWriteKey, userTitle } from "@/lib/user-title";
import { formatSmartTime } from "@/lib/utils";
import { DeletePersonDialog } from "../delete-person-dialog";
import { IdentitiesTable } from "../identities-table";
import { getIntegrationLabel, IntegrationIcon } from "../integration-icons";
import { UserStatusPill } from "../user-status";
import { AccessCard } from "./access-card";
import { EventsTable } from "./events-table";
import { TokensTable } from "./tokens-table";

const STATUS_OPTIONS: Array<User["status"]> = ["invited", "active", "suspended"];

/** Sentinel value for Radix Select when preferredChannel is unset (`null`). */
const PREFERRED_CHANNEL_NONE = "__none__";

const CHANNEL_OPTIONS = [
  { value: "slack", label: "Slack" },
  { value: "telegram", label: "Telegram" },
  { value: "discord", label: "Discord" },
  { value: "teams", label: "Microsoft Teams" },
  { value: "rocketchat", label: "Rocket.Chat" },
  { value: "kapso", label: "WhatsApp" },
  { value: "email", label: "Email" },
  { value: "agentmail", label: "AgentMail" },
  { value: "linear", label: "Linear" },
  { value: "github", label: "GitHub" },
  { value: "gitlab", label: "GitLab" },
  { value: "azure-devops", label: "Azure DevOps" },
  { value: "bitbucket", label: "Bitbucket" },
  { value: "jira", label: "Jira" },
];

const TZ_DATALIST = [
  "America/New_York",
  "America/Los_Angeles",
  "America/Chicago",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Madrid",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Australia/Sydney",
  "UTC",
];

/** Active tab values surfaced in `?tab=`. Unknown values fall back to "profile". */
type TabValue = "profile" | "identities" | "tokens" | "events";
const TAB_VALUES = new Set<TabValue>(["profile", "identities", "tokens", "events"]);
function coerceTab(raw: string | null): TabValue {
  return raw && (TAB_VALUES as Set<string>).has(raw) ? (raw as TabValue) : "profile";
}

/**
 * Read `metadata.comms` the way agents do. Mirrors `getUserCommsPrefs` in
 * `src/utils/requester-comms.ts`. `metadata` is a free-form JSON blob with no
 * write-side validation, so only non-empty string fields survive.
 */
function readComms(user: User): UserCommsPrefs {
  const comms = user.metadata?.comms;
  if (!comms || typeof comms !== "object" || Array.isArray(comms)) return {};
  const record = comms as Record<string, unknown>;
  const pick = (value: unknown) =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  return {
    tone: pick(record.tone),
    language: pick(record.language),
    verbosity: pick(record.verbosity),
  };
}

interface ProfileDraft {
  name: string;
  email: string;
  title: string;
  emailAliases: string[];
  notes: string;
  status: User["status"];
  dailyBudgetUsdRaw: string;
  dailyBudgetUnlimited: boolean;
  preferredChannel: string | null;
  timezone: string;
  commsTone: string;
  commsLanguage: string;
  commsVerbosity: string;
}

function userToDraft(user: User): ProfileDraft {
  const comms = readComms(user);
  return {
    name: user.name,
    email: user.email ?? "",
    title: userTitle(user) ?? "",
    emailAliases: [...(user.emailAliases ?? [])],
    notes: user.notes ?? "",
    status: user.status,
    dailyBudgetUsdRaw: user.dailyBudgetUsd == null ? "" : user.dailyBudgetUsd.toString(),
    dailyBudgetUnlimited: user.dailyBudgetUsd == null,
    preferredChannel: user.preferredChannel ?? null,
    timezone: user.timezone ?? "",
    commsTone: comms.tone ?? "",
    commsLanguage: comms.language ?? "",
    commsVerbosity: comms.verbosity ?? "",
  };
}

/** `titleKey`: the field that the API accepts for the Title (`role` before 2.16.5). */
function draftDiff(
  user: User,
  draft: ProfileDraft,
  titleKey: "title" | "role",
): { changes: Record<string, unknown>; error: string | null } {
  const changes: Record<string, unknown> = {};
  if (draft.name.trim() !== user.name) changes.name = draft.name.trim();
  if ((draft.email.trim() || undefined) !== (user.email ?? undefined)) {
    changes.email = draft.email.trim() === "" ? undefined : draft.email.trim();
  }
  // An empty string clears the Title: JSON drops `undefined`.
  const title = titleEdit(userTitle(user), draft.title);
  if (title !== undefined) changes[titleKey] = title;
  if ((draft.notes.trim() || undefined) !== (user.notes ?? undefined)) {
    changes.notes = draft.notes.trim() === "" ? undefined : draft.notes.trim();
  }
  // emailAliases: compare arrays case-sensitive after trim.
  const beforeAliases = (user.emailAliases ?? []).slice().sort();
  const afterAliases = draft.emailAliases
    .map((a) => a.trim())
    .filter(Boolean)
    .slice()
    .sort();
  if (JSON.stringify(beforeAliases) !== JSON.stringify(afterAliases)) {
    changes.emailAliases = draft.emailAliases.map((a) => a.trim()).filter(Boolean);
  }
  if (draft.status !== user.status) changes.status = draft.status;
  // budget
  let budget: number | null = null;
  if (!draft.dailyBudgetUnlimited) {
    const parsed = Number.parseFloat(draft.dailyBudgetUsdRaw);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return { changes, error: "Budget must be a non-negative number" };
    }
    budget = parsed;
  }
  if ((user.dailyBudgetUsd ?? null) !== budget) changes.dailyBudgetUsd = budget;
  const beforeChannel = user.preferredChannel ?? null;
  const afterChannel = draft.preferredChannel ?? null;
  if (afterChannel !== beforeChannel) {
    changes.preferredChannel = afterChannel;
  }
  if ((draft.timezone.trim() || undefined) !== (user.timezone ?? undefined)) {
    changes.timezone = draft.timezone.trim() === "" ? undefined : draft.timezone.trim();
  }
  // comms travels as its own PATCH field. The server merges it into
  // `metadata.comms` so sibling metadata keys survive. Cleared (all three
  // blank) means `null`, which drops the whole block.
  const currentComms = readComms(user);
  const nextComms: UserCommsPrefs = {};
  if (draft.commsTone.trim()) nextComms.tone = draft.commsTone.trim();
  if (draft.commsLanguage.trim()) nextComms.language = draft.commsLanguage.trim();
  if (draft.commsVerbosity.trim()) nextComms.verbosity = draft.commsVerbosity.trim();
  if (
    nextComms.tone !== currentComms.tone ||
    nextComms.language !== currentComms.language ||
    nextComms.verbosity !== currentComms.verbosity
  ) {
    const anySet = Boolean(nextComms.tone || nextComms.language || nextComms.verbosity);
    changes.comms = anySet ? nextComms : null;
  }
  if (!draft.name.trim()) return { changes, error: "Name is required" };
  return { changes, error: null };
}

/** Saves on its own, like the agent avatar: each pick or upload stores at once. */
function AvatarCard({ user }: { user: User }) {
  const updateUser = useUpdateUser();
  async function saveAvatar(avatar: MediaIcon | null) {
    await updateUser.mutateAsync({ id: user.id, data: { avatar } });
  }
  return (
    <Card className="py-0 gap-0">
      <CardContent className="p-4 space-y-2.5">
        <h2 className="text-sm font-semibold tracking-tight">Avatar</h2>
        <MediaIconField
          value={user.avatar}
          fallback={UserRound}
          uploadPrefix={`/users/${user.id}/avatar`}
          onSave={saveAvatar}
        />
      </CardContent>
    </Card>
  );
}

function ProfileCard({ user }: { user: User }) {
  const updateUser = useUpdateUser();
  const titleKey = titleWriteKey(useApiVersion().data);
  const [draft, setDraft] = useState<ProfileDraft>(() => userToDraft(user));
  const [newAlias, setNewAlias] = useState("");

  // Re-seed when a draft field changes server-side (e.g. after a save). Keyed on
  // the draft fields, so an avatar save does not wipe unsaved profile edits.
  const seedKey = JSON.stringify(userToDraft(user));
  useEffect(() => {
    setDraft(JSON.parse(seedKey) as ProfileDraft);
  }, [seedKey]);

  const { changes, error } = useMemo(
    () => draftDiff(user, draft, titleKey),
    [user, draft, titleKey],
  );
  const hasChanges = Object.keys(changes).length > 0;

  // Keep any non-standard stored channel selectable rather than blanking the Select.
  const channelOptions = useMemo(() => {
    if (
      !draft.preferredChannel ||
      CHANNEL_OPTIONS.some((option) => option.value === draft.preferredChannel)
    ) {
      return CHANNEL_OPTIONS;
    }
    return [
      ...CHANNEL_OPTIONS,
      { value: draft.preferredChannel, label: getIntegrationLabel(draft.preferredChannel) },
    ];
  }, [draft.preferredChannel]);

  async function save() {
    if (error) {
      toast.error(error);
      return;
    }
    if (!hasChanges) return;
    try {
      await updateUser.mutateAsync({ id: user.id, data: changes });
      toast.success("Profile saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save profile");
    }
  }

  function reset() {
    setDraft(userToDraft(user));
    setNewAlias("");
  }

  function addAlias() {
    const value = newAlias.trim();
    if (!value || draft.emailAliases.includes(value)) {
      setNewAlias("");
      return;
    }
    setDraft((d) => ({ ...d, emailAliases: [...d.emailAliases, value] }));
    setNewAlias("");
  }

  function removeAlias(alias: string) {
    setDraft((d) => ({ ...d, emailAliases: d.emailAliases.filter((a) => a !== alias) }));
  }

  return (
    <Card className="py-0 gap-0">
      <CardContent className="p-4 space-y-3.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold tracking-tight">Profile</h2>
          {hasChanges && (
            <Badge
              variant="outline"
              size="tag"
              className="border-status-active/30 text-status-active-strong"
            >
              Unsaved changes
            </Badge>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-5 gap-y-3">
          {/* LEFT COLUMN: identity, title, email aliases. */}
          <div className="space-y-2.5">
            <Field label="Name" htmlFor="f-name" required>
              <Input
                id="f-name"
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder="Jane Smith"
                className="h-8"
              />
            </Field>

            <Field label="Primary email" htmlFor="f-email">
              <Input
                id="f-email"
                type="email"
                value={draft.email}
                onChange={(e) => setDraft((d) => ({ ...d, email: e.target.value }))}
                placeholder="jane@example.com"
                className="h-8 font-mono"
              />
            </Field>

            <Field
              label="Title"
              htmlFor="f-title"
              helper={
                titleKey === "title"
                  ? "Shown to agents in task prompts. It grants nothing."
                  : "Shown to agents in task prompts. An API before 2.16.5 can also match it against the roles that an approval lists."
              }
            >
              <Input
                id="f-title"
                value={draft.title}
                onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
                placeholder="Head of support"
                className="h-8"
              />
            </Field>

            <Field label="Email aliases" htmlFor="f-alias">
              <div className="space-y-1.5">
                {draft.emailAliases.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {draft.emailAliases.map((alias) => (
                      <Badge
                        key={alias}
                        variant="outline"
                        className="font-mono gap-1 normal-case text-meta py-0 h-5"
                      >
                        <span>{alias}</span>
                        <button
                          type="button"
                          onClick={() => removeAlias(alias)}
                          className="text-muted-foreground hover:text-foreground"
                          aria-label="Remove alias"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </Badge>
                    ))}
                  </div>
                )}
                <div className="flex items-center gap-1.5">
                  <Input
                    id="f-alias"
                    value={newAlias}
                    onChange={(e) => setNewAlias(e.target.value)}
                    placeholder="alias@example.com"
                    className="h-8 text-sm font-mono flex-1 min-w-0"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addAlias();
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 shrink-0"
                    onClick={addAlias}
                    disabled={!newAlias.trim()}
                  >
                    <Plus className="h-3 w-3 mr-1" />
                    Add
                  </Button>
                </div>
              </div>
            </Field>
          </div>

          {/* RIGHT COLUMN: operational settings (status / budget / channel / tz). */}
          <div className="space-y-2.5">
            <Field label="Status" htmlFor="f-status">
              <Select
                value={draft.status}
                onValueChange={(v) => setDraft((d) => ({ ...d, status: v as User["status"] }))}
              >
                <SelectTrigger id="f-status" size="sm" className="w-full capitalize">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {STATUS_OPTIONS.map((s) => (
                    <SelectItem key={s} value={s} className="capitalize">
                      {s}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>

            <Field
              label="Daily budget"
              htmlFor="f-budget"
              helper="Soft cap enforced at claim time for MCP tasks."
            >
              <div className="flex items-center gap-3 min-h-8">
                <div className="flex items-center gap-2">
                  <Switch
                    id="f-budget-unlimited"
                    checked={draft.dailyBudgetUnlimited}
                    onCheckedChange={(c) => setDraft((d) => ({ ...d, dailyBudgetUnlimited: c }))}
                  />
                  <Label htmlFor="f-budget-unlimited" className="text-xs">
                    Unlimited
                  </Label>
                </div>
                {!draft.dailyBudgetUnlimited && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted-foreground text-sm">$</span>
                    <Input
                      id="f-budget"
                      type="number"
                      step="0.01"
                      min="0"
                      value={draft.dailyBudgetUsdRaw}
                      onChange={(e) =>
                        setDraft((d) => ({ ...d, dailyBudgetUsdRaw: e.target.value }))
                      }
                      placeholder="5.00"
                      className="h-8 w-24 text-sm font-mono tabular-nums"
                    />
                    <span className="text-muted-foreground text-xs">/day</span>
                  </div>
                )}
              </div>
            </Field>

            <Field label="Preferred channel" htmlFor="f-channel">
              <Select
                value={draft.preferredChannel ?? PREFERRED_CHANNEL_NONE}
                onValueChange={(v) =>
                  setDraft((d) => ({
                    ...d,
                    preferredChannel: v === PREFERRED_CHANNEL_NONE ? null : v,
                  }))
                }
              >
                <SelectTrigger id="f-channel" size="sm" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={PREFERRED_CHANNEL_NONE}>
                    <div className="flex items-center gap-2 text-muted-foreground">
                      <Minus className="h-3.5 w-3.5 shrink-0" />
                      <span>Not set (UI only)</span>
                    </div>
                  </SelectItem>
                  {channelOptions.map((c) => (
                    <SelectItem key={c.value} value={c.value}>
                      <div className="flex items-center gap-2">
                        <IntegrationIcon
                          kind={c.value}
                          className="h-3.5 w-3.5 text-muted-foreground"
                        />
                        <span>{c.label}</span>
                      </div>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>

            <Field label="Timezone" htmlFor="f-tz">
              <Input
                id="f-tz"
                value={draft.timezone}
                onChange={(e) => setDraft((d) => ({ ...d, timezone: e.target.value }))}
                placeholder="America/New_York"
                className="h-8 font-mono"
                list="people-tz-list"
              />
              <datalist id="people-tz-list">
                {TZ_DATALIST.map((tz) => (
                  <option key={tz} value={tz} />
                ))}
              </datalist>
            </Field>
          </div>
        </div>

        {/* Full-width Notes row: compact default height, still user-resizable. */}
        <Field label="Notes" htmlFor="f-notes" helper="Operator notes only. Not shown to the user.">
          <Textarea
            id="f-notes"
            value={draft.notes}
            onChange={(e) => setDraft((d) => ({ ...d, notes: e.target.value }))}
            placeholder="On parental leave through June. Reach out via Slack DM, not email."
            className="min-h-[76px] text-sm resize-y"
          />
        </Field>

        {/* Communication preferences: free-form strings persisted under `metadata.comms`. */}
        <div className="space-y-2 pt-3 border-t border-border-subtle">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-meta font-medium uppercase tracking-wide text-muted-foreground">
              Communication preferences
            </h3>
            <span className="text-meta text-muted-foreground">
              Guides agent replies (tone, language, verbosity).
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Field label="Tone" htmlFor="f-comms-tone">
              <Input
                id="f-comms-tone"
                value={draft.commsTone}
                onChange={(e) => setDraft((d) => ({ ...d, commsTone: e.target.value }))}
                placeholder="casual"
                className="h-8"
              />
            </Field>

            <Field label="Language" htmlFor="f-comms-language">
              <Input
                id="f-comms-language"
                value={draft.commsLanguage}
                onChange={(e) => setDraft((d) => ({ ...d, commsLanguage: e.target.value }))}
                placeholder="Ukrainian"
                className="h-8"
              />
            </Field>

            <Field label="Verbosity" htmlFor="f-comms-verbosity">
              <Input
                id="f-comms-verbosity"
                value={draft.commsVerbosity}
                onChange={(e) => setDraft((d) => ({ ...d, commsVerbosity: e.target.value }))}
                placeholder="terse"
                className="h-8"
              />
            </Field>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-3 border-t border-border-subtle">
          {error && <span className="text-xs text-status-error-strong mr-auto">{error}</span>}
          <Button variant="outline" size="sm" onClick={reset} disabled={!hasChanges}>
            Discard
          </Button>
          <Button
            size="sm"
            onClick={save}
            disabled={!hasChanges || !!error || updateUser.isPending}
          >
            {updateUser.isPending ? "Saving…" : "Save changes"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function Field({
  label,
  htmlFor,
  helper,
  required,
  children,
}: {
  label: string;
  htmlFor?: string;
  helper?: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1">
      <Label
        htmlFor={htmlFor}
        className="text-meta font-medium uppercase tracking-wide text-muted-foreground"
      >
        {label}
        {required && <span className="text-status-error-strong">*</span>}
      </Label>
      {children}
      {helper && <p className="text-meta text-muted-foreground">{helper}</p>}
    </div>
  );
}

/* ── Page ─────────────────────────────────────────────────────────────────── */

export default function PersonDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { data: user, isLoading, error } = useUser(id);
  const roles = useRolesGate();
  const isAdmin = useIsAdmin();
  const { operatorTab } = useGrantsState();
  const { userId: ownId } = useCurrentUser();
  const [deleteOpen, setDeleteOpen] = useState(false);

  // Tabs are URL-driven (`?tab=profile|identities|events`) so deep-linking,
  // refresh, and shared screenshots all land on the right tab. Mirrors the
  // `?q=` pattern from the People list page (`replace: true` so back-button
  // pops out to `/people`, not through every tab switch).
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = coerceTab(searchParams.get("tab"));
  const setTab = useCallback(
    (next: string) => {
      setSearchParams(
        (current) => {
          const out = new URLSearchParams(current);
          if (next === "profile") out.delete("tab");
          else out.set("tab", next);
          return out;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const identitiesCount = useMemo(() => user?.identities?.length ?? 0, [user]);
  const aliasesCount = useMemo(() => user?.emailAliases?.length ?? 0, [user]);
  const tokensCount = useMemo(() => user?.tokens?.length ?? 0, [user]);

  if (isLoading) return <PageSkeleton />;

  if (error || !user) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={() => navigate("/people")}
          className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" /> Back to People
        </button>
        <Card>
          <CardContent className="p-6 text-center text-muted-foreground">
            User not found.
          </CardContent>
        </Card>
      </div>
    );
  }

  const title = userTitle(user);
  const isSelfToken = !operatorTab && user.id === ownId;
  const canDelete = isAdmin && (operatorTab || ownId !== null);

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-3 overflow-hidden">
      <div className="shrink-0">
        <button
          type="button"
          onClick={() => navigate("/people")}
          className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" /> Back to People
        </button>
      </div>

      <div className="flex items-center gap-3 shrink-0 flex-wrap">
        <UserAvatar id={user.id} name={user.name} avatar={user.avatar ?? null} size="default" />
        <h1 className="text-2xl font-semibold tracking-tight">{user.name}</h1>
        <UserStatusPill status={user.status} />
        {user.email && (
          <span className="text-sm text-muted-foreground font-mono">{user.email}</span>
        )}
        {title && (
          <Badge variant="outline" size="tag">
            {title}
          </Badge>
        )}
      </div>

      <Tabs value={tab} onValueChange={setTab} className="flex flex-col flex-1 min-h-0">
        <TabsList className="shrink-0">
          <TabsTrigger value="profile">Profile</TabsTrigger>
          <TabsTrigger value="identities">
            Identities ({identitiesCount + aliasesCount})
          </TabsTrigger>
          <TabsTrigger value="tokens">Tokens ({tokensCount})</TabsTrigger>
          <TabsTrigger value="events">Events</TabsTrigger>
        </TabsList>

        <TabsContent value="profile" className="mt-3 overflow-y-auto">
          <DetailPageBody
            main={
              <div className="space-y-3">
                {roles.supported ? (
                  <AccessCard key={user.id} user={user} />
                ) : roles.pending ? (
                  // Reserve the card's place, so it does not push the profile down.
                  <Skeleton className="h-48 rounded-xl" />
                ) : null}
                <ProfileCard user={user} />
                <AvatarCard user={user} />
              </div>
            }
            rail={
              <DetailPageRail>
                <QuickStats>
                  <QuickStat
                    label="Identities"
                    value={<span className="font-mono tabular-nums">{identitiesCount}</span>}
                  />
                  <QuickStat
                    label="Aliases"
                    value={<span className="font-mono tabular-nums">{aliasesCount}</span>}
                  />
                  <QuickStat
                    label="Tokens"
                    value={<span className="font-mono tabular-nums">{tokensCount}</span>}
                  />
                  <QuickStat
                    label="Joined"
                    value={
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span>{formatRelative(user.createdAt)}</span>
                        </TooltipTrigger>
                        <TooltipContent className="font-mono text-[10px]">
                          {formatSmartTime(user.createdAt)}
                        </TooltipContent>
                      </Tooltip>
                    }
                  />
                  <QuickStat
                    label="Last update"
                    value={
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span>{formatRelative(user.lastUpdatedAt)}</span>
                        </TooltipTrigger>
                        <TooltipContent className="font-mono text-[10px]">
                          {formatSmartTime(user.lastUpdatedAt)}
                        </TooltipContent>
                      </Tooltip>
                    }
                  />
                </QuickStats>

                {canDelete ? (
                  <DangerZone>
                    <Button
                      type="button"
                      variant="destructive-outline"
                      size="sm"
                      className="w-full"
                      disabled={isSelfToken}
                      onClick={() => setDeleteOpen(true)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Delete person
                    </Button>
                    {isSelfToken ? (
                      <p className="text-meta text-muted-foreground">
                        You cannot delete your own account.
                      </p>
                    ) : null}
                  </DangerZone>
                ) : null}
              </DetailPageRail>
            }
          />
        </TabsContent>

        <TabsContent value="identities" className="mt-3 overflow-y-auto">
          <Card className="py-0 gap-0">
            <CardContent className="p-4">
              <IdentitiesTable user={user} />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="tokens" className="mt-3 overflow-y-auto">
          <TokensTable user={user} />
        </TabsContent>

        <TabsContent value="events" className="mt-3 overflow-y-auto">
          <Card className="py-0 gap-0">
            <CardContent className="p-4">
              <EventsTable userId={user.id} />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <DeletePersonDialog
        user={user}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onDeleted={(job) =>
          void navigate("/people", {
            state: { deleteJob: { id: job.id, name: user.name } },
          })
        }
      />
    </div>
  );
}
