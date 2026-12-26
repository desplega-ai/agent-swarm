import { ArrowLeft, Check, Pencil, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useAgent, useUpdateAgentName, useUpdateAgentProfile } from "@/api/hooks/use-agents";
import { useSessionCosts } from "@/api/hooks/use-costs";
import { useAgentMcpServers, useUninstallMcpServer } from "@/api/hooks/use-mcp-servers";
import { useAgentSkills, useUninstallSkill } from "@/api/hooks/use-skills";
import { useTasks } from "@/api/hooks/use-tasks";
import type {
  Agent,
  AgentAvatar,
  AgentSkill,
  AgentTask,
  McpServerWithInstallInfo,
} from "@/api/types";
import { AgentActivityGraph } from "@/components/shared/agent-activity-graph";
import { AgentAvatar as AgentAvatarDisc } from "@/components/shared/agent-avatar";
import { AgentRuntimePoolSelect } from "@/components/shared/agent-runtime-pool-select";
import { AgentRuntimeSettings } from "@/components/shared/agent-runtime-settings";
import { AgentSlackIconField } from "@/components/shared/agent-slack-icon-field";
import { AgentStatusBadge } from "@/components/shared/agent-status-badge";
import { BetaTag } from "@/components/shared/beta-tag";
import { HarnessCell } from "@/components/shared/harness-cell";
import { ListPager, resolveListPage } from "@/components/shared/list-pager";
import { MediaIconField } from "@/components/shared/media-icon-field";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { StatusBadge } from "@/components/shared/status-badge";
import {
  ignoreRowClickFromInteractives,
  TasksColumnsMenu,
  TasksTable,
  useTasksColumns,
} from "@/components/shared/tasks-table";
import { UsageSummary } from "@/components/shared/usage-summary";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  DetailPageBody,
  DetailPageRail,
  QuickStat,
  QuickStats,
} from "@/components/ui/detail-page-layout";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useIsMobile } from "@/hooks/use-mobile";
import { readNumberParam, readStringParam, useUrlSearchState } from "@/hooks/use-url-search-state";
import { resolveAgentIcon } from "@/lib/agent-icon";
import { useRuntimePoolsGate } from "@/lib/runtime-pools";
import { taskListTitle } from "@/lib/task-title";
import { useCan } from "@/lib/use-can";
import { cn, formatSmartTime } from "@/lib/utils";
import { CredentialsPanel } from "./credentials-panel";
import { RuntimeInstancesSection } from "./runtime-instances-section";
import { WorkerTokenControl } from "./worker-token-dialog";

const PAGE_SIZE = 100;

type MdField = "soulMd" | "identityMd" | "claudeMd" | "toolsMd" | "setupScript" | "heartbeatMd";

const AGENT_TABS = [
  "profile",
  "credentials",
  "documents",
  "tasks",
  "skills",
  "mcp-servers",
  "usage",
] as const;

// Seven tabs do not fit a phone: the list scrolls sideways inside itself
// instead of clipping the last tabs or widening the page.
const SCROLLABLE_TABS_LIST =
  "w-full justify-start overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:w-fit";

const DOCUMENT_FIELDS: Array<{ field: MdField; tab: string; label: string }> = [
  { field: "soulMd", tab: "soul", label: "SOUL.md" },
  { field: "identityMd", tab: "identity", label: "IDENTITY.md" },
  { field: "claudeMd", tab: "claude", label: "CLAUDE.md" },
  { field: "toolsMd", tab: "tools", label: "TOOLS.md" },
  { field: "setupScript", tab: "setup", label: "Setup script" },
  { field: "heartbeatMd", tab: "heartbeat", label: "HEARTBEAT.md" },
];

function MarkdownDocumentEditor({
  field,
  label,
  agent,
  onSave,
  saving,
  heading,
  readOnly = false,
}: {
  field: MdField;
  label: string;
  agent: Agent;
  onSave: (field: MdField, value: string) => void;
  saving: boolean;
  /** Replaces the label, e.g. the phone's document picker, so the picker and Edit share one row. */
  heading?: React.ReactNode;
  /** Shows the content without Edit, with `readOnly` as the reason when it is a string. */
  readOnly?: boolean | string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const value = agent[field] ?? "";

  function start() {
    setDraft(value);
    setEditing(true);
  }
  function cancel() {
    setEditing(false);
  }
  function save() {
    onSave(field, draft);
    setEditing(false);
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        {heading ?? <h3 className="text-sm font-semibold text-muted-foreground">{label}</h3>}
        {readOnly ? (
          typeof readOnly === "string" && (
            <span className="text-xs text-muted-foreground">{readOnly}</span>
          )
        ) : !editing ? (
          <Button size="sm" variant="ghost" onClick={start}>
            <Pencil className="h-3.5 w-3.5 mr-1.5" />
            Edit
          </Button>
        ) : (
          <div className="flex items-center gap-1">
            <Button size="sm" onClick={save} disabled={saving}>
              <Check className="h-3.5 w-3.5 mr-1.5" />
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={cancel}>
              <X className="h-3.5 w-3.5 mr-1.5" />
              Cancel
            </Button>
          </div>
        )}
      </div>
      {editing ? (
        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className="min-h-[420px] font-mono text-xs"
          autoFocus
        />
      ) : value ? (
        <pre className="rounded-md border border-border/50 bg-muted/30 p-3 text-xs font-mono leading-relaxed text-foreground max-md:whitespace-pre-wrap max-md:break-words md:overflow-auto md:max-h-[60vh]">
          {value}
        </pre>
      ) : (
        <EmptyPanel>
          {readOnly ? "No content yet." : "No content yet. Click Edit to add it."}
        </EmptyPanel>
      )}
    </div>
  );
}

function EmptyPanel({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center">
      <p className="text-sm text-muted-foreground text-pretty">{children}</p>
    </div>
  );
}

/** One setting or fact of the profile card, labelled as the runtime settings label theirs. */
function ProfileField({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5 text-sm">
      <div className="font-medium leading-none">{label}</div>
      <div className="text-pretty">{children}</div>
    </div>
  );
}

/** The skills or MCP servers of the agent, as rows of one card. */
function InstalledList({
  loading,
  empty,
  children,
}: {
  loading: boolean;
  /** Shown when the loaded list has no rows. */
  empty: string;
  children: React.ReactNode[];
}) {
  if (loading) return <Skeleton className="h-48 w-full rounded-xl" />;
  if (children.length === 0) return <EmptyPanel>{empty}</EmptyPanel>;
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <ul className="divide-y divide-border-subtle">{children}</ul>
    </Card>
  );
}

/** One skill or MCP server: the name opens its page. */
function InstalledItemRow({
  to,
  name,
  description,
  active,
  onUninstall,
}: {
  to: string;
  name: string;
  description?: string | null;
  active: boolean;
  onUninstall: () => void;
}) {
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link
            to={to}
            className="rounded-sm text-sm font-medium break-words text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            {name}
          </Link>
          {active ? null : (
            <Badge
              variant="outline"
              size="tag"
              className="border-status-neutral/30 text-status-neutral-strong"
            >
              Inactive
            </Badge>
          )}
        </div>
        {description ? (
          <p className="line-clamp-2 text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <Button
        variant="ghost"
        size="sm"
        className="shrink-0 text-muted-foreground hover:text-foreground"
        aria-label={`Uninstall ${name}`}
        onClick={onUninstall}
      >
        Uninstall
      </Button>
    </li>
  );
}

export default function AgentDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const { data: agent, isLoading } = useAgent(id!);
  const updateName = useUpdateAgentName();
  const updateProfile = useUpdateAgentProfile();
  const runtimePools = useRuntimePoolsGate();
  // Workers run the setup script as bash at boot: only an admin may change it.
  const canWriteSetupScript = useCan("agent.setup-script.write");

  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState("");

  const { searchParams, setParam } = useUrlSearchState();
  const tabParam = searchParams.get("tab");
  const activeTab = AGENT_TABS.includes(tabParam as (typeof AGENT_TABS)[number])
    ? (tabParam as string)
    : "profile";
  const setActiveTab = useCallback(
    (value: string) => {
      setParam("tab", value, { defaultValue: "profile" });
    },
    [setParam],
  );

  const docTypeParam = searchParams.get("docType");
  const activeDocType = DOCUMENT_FIELDS.some((d) => d.tab === docTypeParam)
    ? (docTypeParam as string)
    : "soul";
  const setActiveDocType = useCallback(
    (value: string) => {
      setParam("docType", value, { defaultValue: "soul" });
    },
    [setParam],
  );

  // Task tab filters
  const taskSearch = readStringParam(searchParams, "taskSearch");
  const taskStatus = readStringParam(searchParams, "taskStatus", "all");
  const taskPage = readNumberParam(searchParams, "taskPage", 0, { min: 0 });

  const taskFilters = useMemo(() => {
    const f: {
      agentId?: string;
      status?: string;
      search?: string;
      limit: number;
      offset: number;
      includeTotal: true;
    } = {
      agentId: id,
      limit: PAGE_SIZE,
      offset: taskPage * PAGE_SIZE,
      includeTotal: true,
    };
    if (taskStatus !== "all") f.status = taskStatus;
    if (taskSearch) f.search = taskSearch;
    return f;
  }, [id, taskStatus, taskSearch, taskPage]);

  // Each tab reads its rows when it opens.
  const { data: tasksData, isLoading: tasksLoading } = useTasks(taskFilters, {
    enabled: activeTab === "tasks",
    keepPreviousData: true,
  });
  const { data: agentCosts, isLoading: agentCostsLoading } = useSessionCosts({
    agentId: id,
    limit: 1000,
    enabled: activeTab === "usage",
  });
  const { data: agentSkillsData, isLoading: agentSkillsLoading } = useAgentSkills(
    id!,
    activeTab === "skills",
  );
  const uninstallSkill = useUninstallSkill();
  const agentSkillsList = agentSkillsData?.skills ?? [];
  const { data: agentMcpServersData, isLoading: agentMcpServersLoading } = useAgentMcpServers(
    id!,
    activeTab === "mcp-servers",
  );
  const uninstallMcpServer = useUninstallMcpServer();
  const agentMcpServersList = agentMcpServersData?.servers ?? [];

  // A stale `?taskPage=` moves to a real page once the total is known.
  const { page: taskListPage, stale: taskPageStale } = resolveListPage(
    taskPage,
    PAGE_SIZE,
    tasksData?.total,
  );
  useEffect(() => {
    if (taskPageStale) setParam("taskPage", taskListPage, { defaultValue: "0" });
  }, [setParam, taskListPage, taskPageStale]);

  function startEditing() {
    setEditName(agent?.name ?? "");
    setEditing(true);
  }

  function saveName() {
    if (id && editName.trim()) {
      updateName.mutate({ id, name: editName.trim() });
    }
    setEditing(false);
  }

  function saveField(field: MdField, value: string) {
    if (id) {
      updateProfile.mutate({ id, profile: { [field]: value } });
    }
  }

  /** The Avatar field shows its own toast, so it awaits the save. */
  async function saveAvatar(avatar: AgentAvatar | null) {
    if (!id) return;
    await updateProfile.mutateAsync({ id, profile: { avatar } });
  }

  const onTaskClicked = useMemo(
    () =>
      ignoreRowClickFromInteractives<AgentTask>((event) => {
        if (event.data) void navigate(`/tasks/${event.data.id}`);
      }),
    [navigate],
  );

  const taskColumns = useTasksColumns({
    storageKey: "agent-detail-tasks",
    hiddenColumns: ["agent"],
    defaultHiddenColumns: ["cost", "source", "type", "deps", "tags"],
    defaultHiddenForNewColumns: ["cost"],
  });

  if (isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-9 w-64 max-w-full" />
        <Skeleton className="h-9 w-full max-w-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    );
  }

  if (!agent) {
    return <p className="text-muted-foreground">Agent not found.</p>;
  }

  return (
    <div className="flex flex-col gap-3 md:flex-1 md:min-h-0 md:overflow-hidden">
      <div className="hidden shrink-0 md:block">
        <button
          type="button"
          onClick={() => navigate("/agents")}
          className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          <ArrowLeft className="h-4 w-4" /> Back to Agents
        </button>
      </div>

      {/* Name row wraps on a phone: role and status drop under the name
          instead of squeezing it to one word per line. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 shrink-0">
        <Button
          variant="ghost"
          size="icon"
          className="-ml-2 -mr-1 md:hidden"
          onClick={() => navigate("/agents")}
          aria-label="Back to Agents"
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        {editing ? (
          <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
            <AgentAvatarDisc agentId={id} agentName={agent.name} size="md" className="shrink-0" />
            <Input
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              className="h-10 min-w-0 flex-1 text-xl font-semibold sm:h-11 sm:w-72 sm:flex-none sm:text-2xl"
              onKeyDown={(e) => {
                if (e.key === "Enter") saveName();
                if (e.key === "Escape") setEditing(false);
              }}
              autoFocus
            />
            <Button size="icon" variant="ghost" onClick={saveName} aria-label="Save name">
              <Check className="h-4 w-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              onClick={() => setEditing(false)}
              aria-label="Cancel rename"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-2.5">
            <AgentAvatarDisc agentId={id} agentName={agent.name} size="md" />
            <h1 className="min-w-0 break-words text-2xl font-bold tracking-tight text-balance sm:text-3xl">
              {agent.name}
            </h1>
            <Button
              size="icon"
              variant="ghost"
              className="shrink-0"
              onClick={startEditing}
              aria-label="Rename agent"
            >
              <Pencil className="h-4 w-4" />
            </Button>
          </div>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          {agent.role && (
            <span className="text-sm text-muted-foreground font-medium sm:text-base">
              {agent.role}
            </span>
          )}
          <AgentStatusBadge agent={agent} size="md" />
          <WorkerTokenControl key={agent.id} agent={agent} />
        </div>
      </div>

      <Tabs
        value={activeTab}
        onValueChange={setActiveTab}
        className="flex flex-col md:flex-1 md:min-h-0"
      >
        {/* On a phone the header scrolls away and the tabs stay pinned, as on the task page. */}
        <div className="sticky top-0 z-20 -mx-4 shrink-0 bg-background px-4 py-2 md:static md:mx-0 md:bg-transparent md:p-0">
          <TabsList className={cn("shrink-0", SCROLLABLE_TABS_LIST)}>
            <TabsTrigger value="profile">Profile</TabsTrigger>
            <TabsTrigger value="credentials">Credentials</TabsTrigger>
            <TabsTrigger value="documents">Documents</TabsTrigger>
            <TabsTrigger value="tasks">Tasks</TabsTrigger>
            <TabsTrigger value="skills">Skills</TabsTrigger>
            <TabsTrigger value="mcp-servers">MCP servers</TabsTrigger>
            <TabsTrigger value="usage">Usage</TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="profile" className="mt-2 md:mt-4 md:overflow-y-auto">
          <DetailPageBody
            main={
              <div className="space-y-4">
                <Card className="gap-0 py-0">
                  <CardContent className="p-4">
                    <div className="space-y-5">
                      <AgentRuntimeSettings agent={agent} />
                      <ProfileField label="Avatar">
                        <MediaIconField
                          value={agent.avatar}
                          fallback={resolveAgentIcon(null, {
                            agentId: agent.id,
                            isLead: agent.isLead,
                            role: agent.role ?? null,
                            agentName: agent.name,
                          })}
                          uploadPrefix={`/agents/${agent.id}/avatar`}
                          onSave={saveAvatar}
                        />
                      </ProfileField>
                      <ProfileField label="Slack icon">
                        <AgentSlackIconField agent={agent} />
                      </ProfileField>
                      {runtimePools.open && (
                        <ProfileField
                          label={
                            <span className="inline-flex items-center gap-2">
                              Runtime pool
                              <BetaTag tooltip="Run agents on Docker or E2B runtimes" side="top" />
                            </span>
                          }
                        >
                          <AgentRuntimePoolSelect agent={agent} />
                        </ProfileField>
                      )}
                      {agent.description && (
                        <ProfileField label="Description">{agent.description}</ProfileField>
                      )}
                      {agent.capabilities && agent.capabilities.length > 0 && (
                        <ProfileField label="Capabilities">
                          {agent.capabilities.join(", ")}
                        </ProfileField>
                      )}
                    </div>
                  </CardContent>
                </Card>
                <Card className="gap-0 py-0">
                  <CardContent className="space-y-3 p-4">
                    <h3 className="text-sm font-semibold">Task activity</h3>
                    <AgentActivityGraph agentId={agent.id} />
                  </CardContent>
                </Card>
                <RuntimeInstancesSection agent={agent} />
              </div>
            }
            rail={
              <DetailPageRail>
                <QuickStats>
                  {agent.harnessProvider && (
                    <QuickStat
                      label="Harness"
                      value={
                        <HarnessCell
                          harnessProvider={agent.harnessProvider}
                          credStatus={agent.credStatus}
                          claudeTransport={agent.claudeTransport}
                        />
                      }
                    />
                  )}
                  {(agent.capacity || agent.maxTasks != null) && (
                    <QuickStat
                      label="Capacity"
                      value={
                        agent.capacity
                          ? `${agent.capacity.current} of ${agent.capacity.max}`
                          : `Max ${agent.maxTasks}`
                      }
                      mono
                    />
                  )}
                  <QuickStat label="Joined" value={formatSmartTime(agent.createdAt)} />
                  <QuickStat label="Updated" value={formatSmartTime(agent.lastUpdatedAt)} />
                </QuickStats>
              </DetailPageRail>
            }
          />
        </TabsContent>

        <TabsContent value="credentials" className="mt-2 md:mt-4 md:overflow-y-auto">
          <CredentialsPanel agent={agent} />
        </TabsContent>

        <TabsContent
          value="documents"
          className="mt-2 flex flex-col md:mt-4 md:flex-1 md:min-h-0 md:overflow-hidden"
        >
          <Tabs
            value={activeDocType}
            onValueChange={setActiveDocType}
            className="flex flex-col md:flex-1 md:min-h-0"
          >
            <TabsList className={cn("shrink-0 max-md:hidden", SCROLLABLE_TABS_LIST, "sm:w-full")}>
              {DOCUMENT_FIELDS.map(({ tab, label, field }) => {
                const empty = !agent[field];
                return (
                  <TabsTrigger key={tab} value={tab} className="gap-1.5">
                    {label}
                    {empty && <span className="text-xs text-muted-foreground">empty</span>}
                  </TabsTrigger>
                );
              })}
            </TabsList>
            {DOCUMENT_FIELDS.map(({ tab, label, field }) => (
              <TabsContent key={tab} value={tab} className="mt-1 md:mt-3 md:overflow-y-auto">
                <MarkdownDocumentEditor
                  heading={
                    <Select value={activeDocType} onValueChange={setActiveDocType}>
                      <SelectTrigger className="h-9 w-48 md:hidden" aria-label="Document">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {DOCUMENT_FIELDS.map((d) => (
                          <SelectItem key={d.tab} value={d.tab}>
                            {d.label}
                            {agent[d.field] ? "" : " (empty)"}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  }
                  field={field}
                  label={label}
                  agent={agent}
                  onSave={saveField}
                  saving={updateProfile.isPending}
                  readOnly={
                    field === "setupScript" && !canWriteSetupScript
                      ? "Only an admin can change it."
                      : false
                  }
                />
              </TabsContent>
            ))}
          </Tabs>
        </TabsContent>

        <TabsContent
          value="tasks"
          className="mt-2 flex flex-col gap-3 md:mt-4 md:flex-1 md:min-h-0"
        >
          <div className="flex flex-wrap items-center gap-2 shrink-0 sm:gap-3">
            <div className="relative min-w-0 flex-1 basis-48 sm:max-w-sm">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder="Search tasks..."
                value={taskSearch}
                onChange={(e) => setParam("taskSearch", e.target.value, { reset: ["taskPage"] })}
                className="pl-9"
              />
            </div>
            <Select
              value={taskStatus}
              onValueChange={(value) =>
                setParam("taskStatus", value, {
                  defaultValue: "all",
                  reset: ["taskPage"],
                })
              }
            >
              <SelectTrigger className="w-[140px] sm:w-[160px]">
                <SelectValue placeholder="Status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="pending">Pending</SelectItem>
                <SelectItem value="in_progress">In progress</SelectItem>
                <SelectItem value="completed">Completed</SelectItem>
                <SelectItem value="failed">Failed</SelectItem>
                <SelectItem value="cancelled">Cancelled</SelectItem>
                <SelectItem value="superseded">Superseded</SelectItem>
                <SelectItem value="skipped">Skipped</SelectItem>
              </SelectContent>
            </Select>
            {isMobile ? null : (
              <div className="ml-auto">
                <TasksColumnsMenu state={taskColumns} />
              </div>
            )}
          </div>

          {/* The grid clips its columns at phone width; the tasks list page
              renders the same rows as cards below md. */}
          {isMobile ? (
            <MobileList
              label="Agent tasks"
              loading={tasksLoading}
              emptyMessage="No tasks for this agent"
            >
              {(tasksData?.tasks ?? []).map((task) => (
                <MobileListRow
                  key={task.id}
                  to={`/tasks/${task.id}`}
                  title={taskListTitle(task)}
                  status={<StatusBadge status={task.status} />}
                  meta={[formatSmartTime(task.createdAt)]}
                />
              ))}
            </MobileList>
          ) : (
            <TasksTable
              rowData={tasksData?.tasks ?? []}
              loading={tasksLoading}
              onRowClicked={onTaskClicked}
              columns={taskColumns}
              emptyMessage="No tasks for this agent"
              pagination={false}
            />
          )}

          <ListPager
            page={taskListPage}
            pageSize={PAGE_SIZE}
            total={tasksData?.total ?? 0}
            pageSizeOptions={[PAGE_SIZE]}
            onPageChange={(next) => setParam("taskPage", next, { defaultValue: "0" })}
            onPageSizeChange={() => {}}
            emptyLabel="0 tasks"
          />
        </TabsContent>

        <TabsContent value="skills" className="mt-2 md:mt-4 md:overflow-y-auto">
          <InstalledList loading={agentSkillsLoading} empty="No skills installed for this agent.">
            {agentSkillsList.map((skill: AgentSkill) => (
              <InstalledItemRow
                key={skill.id}
                to={`/skills/${skill.id}`}
                name={skill.name}
                description={skill.description}
                active={skill.isActive}
                onUninstall={() => uninstallSkill.mutate({ skillId: skill.id, agentId: id! })}
              />
            ))}
          </InstalledList>
        </TabsContent>

        <TabsContent value="mcp-servers" className="mt-2 md:mt-4 md:overflow-y-auto">
          <InstalledList
            loading={agentMcpServersLoading}
            empty="No MCP servers installed for this agent."
          >
            {agentMcpServersList.map((server: McpServerWithInstallInfo) => (
              <InstalledItemRow
                key={server.id}
                to={`/integrations/tools/mcp-servers/${server.id}`}
                name={server.name}
                description={server.description || server.transport}
                active={server.isActive}
                onUninstall={() => uninstallMcpServer.mutate({ serverId: server.id, agentId: id! })}
              />
            ))}
          </InstalledList>
        </TabsContent>

        <TabsContent value="usage" className="mt-4">
          {agentCostsLoading ? (
            <Skeleton className="h-64 w-full rounded-xl" />
          ) : (
            <UsageSummary costs={agentCosts ?? []} daysBack={30} />
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
