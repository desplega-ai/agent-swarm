import { expect, test } from "bun:test";
import ts from "typescript";
import "../be/db";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

// Top-level declarations that carry code, exported or not. Re-exports, imports, types and
// top-level statements (the configure*Dependencies wiring) are not bodies.
function topLevelBodies(source: string): string[] {
  const file = ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  for (const node of file.statements) {
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations)
        names.add(declaration.name.getText(file));
    } else if (
      ((ts.isFunctionDeclaration(node) && node.body) ||
        ts.isClassDeclaration(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isModuleDeclaration(node)) &&
      node.name
    ) {
      names.add(node.name.getText(file));
    }
  }
  return [...names].sort();
}

// Top-level bodies in src/be/db.ts, frozen at main 7e6b97bf. The list may only shrink: delete an
// entry when its code moves to src/be/db/<domain>/. Do not add to it; add a domain module instead.
const frozenFacadeBodies = `BINARY_SKILL_FILE_PLACEHOLDER
BUDGETED_IDENTITY_FIELDS
ELIGIBILITY_SCAN_BATCH_SIZE
GENERATED_PULL_REQUEST_DESCRIPTION
GENERATED_PULL_REQUEST_INTENT
GENERATED_PULL_REQUEST_PROVIDER_ID
GENERATED_PULL_REQUEST_SOURCE
HUMAN_FREE_SQL
KvTypeCollisionError
PENDING_SLACK_MESSAGE_TS_PREFIX
RESERVED_CONFIG_PLACEHOLDER
ROUTING_HOLDER_SQL
SCHEDULE_TEMPLATE_PREVIEW_LENGTH
SKILL_FILE_LIMITS
SKILL_SLIM_COLUMNS
STEERING_MESSAGE_SELECT
UNATTRIBUTED_USER_ID
VERSIONABLE_FIELDS
WEEK_SECONDS
abandonSlackOutcomeDelivery
acceptTask
assertSkillFileLimits
assetKeyPrefixPattern
assetSummaryQueries
autoEncryptLegacyPlaintextSecrets
bindSlackMessageTimestamp
bumpSkillVersion
byteSize
cancelApprovalRequestById
cancelPendingApprovalRequestsForRun
cancelPendingSteeringForTask
captureRoutingDecisionSnapshot
cascadeFailDependents
checkDependencies
checkoutPromptTemplate
claimApprovalCancellationNotification
claimInboxMessages
claimKv
claimMentions
claimOfferedTask
claimTask
cleanupAgentSessions
cleanupStaleSessions
clearKeyRateLimit
completeApprovalCancellationNotificationClaim
countActiveScriptRuns
countAllMetrics
countAllPages
countKv
countMetricsByAgent
countPagesByAgent
countScriptRunJournalAgentTaskSteps
countScriptRunJournalSteps
countScriptRuns
countSessions
countWorkflowRuns
createAgentMailInboxMapping
createAppVersion
createApprovalRequest
createChannel
createContextSnapshot
createInboxMessage
createLogEntry
createMcpServer
createMetric
createMetricVersion
createPage
createPageVersion
createScheduledTask
createScriptRun
createService
createSessionCost
createSessionLogs
createSkill
createSteeringMessage
createSwarmRepo
createTaskExtended
createUser
createWaitState
createWorkflow
createWorkflowRun
createWorkflowRunStep
createWorkflowVersion
credentialKey
currentAssetKey
decodeKvRow
defaultProviderId
defaultProviderKey
deleteActiveSession
deleteActiveSessionById
deleteAgentMailInboxMapping
deleteBudget
deleteChannel
deleteKv
deleteMcpServer
deleteMetric
deletePage
deletePricingRow
deletePromptTemplate
deleteScheduledTask
deleteService
deleteServicesByAgentId
deleteSkill
deleteSkillFile
deleteSlackMessageRecord
deleteSwarmConfig
deleteSwarmConfigByKey
deleteSwarmRepo
deleteTaskAttachment
deleteUser
deleteWorkflow
deleteWorkflowRows
detachTaskFromWorkflowRunStep
emitBuiltInIntegrationConnectedOnce
emitMcpServerConnectedTelemetry
emitTaskLifecycleTelemetryAfterCommit
emitWorkflowTerminalTelemetry
encodeKvValue
ensureSlackDelegationActivation
ensureSlackRenderV2Activation
failPendingResumeIfUnclaimed
findLatestRoutingCandidate
findRecentSimilarTasks
findTaskByAgentMailThread
getActivePricingRow
getActiveSessionForTask
getActiveSessions
getAgentMailInboxMapping
getAgentMailInboxMappingsByAgent
getAgentMcpServers
getAgentSkills
getAgentWithTasks
getAllAgentMailInboxMappings
getAllAgentsWithTasks
getAllChannelActivityCursors
getAllChannels
getAllLogs
getAllPricingRows
getAllServices
getAllSessionCosts
getAllUsers
getAppVersion
getAppVersions
getApprovalRequestById
getApprovalRequestByStepId
getAssetKeyMapping
getAssetKeyMappingByProvider
getAttributionByPerson
getAvailableKeyIndices
getBudget
getBudgetRefusalNotification
getBudgets
getChannelActivityCursor
getChannelById
getChannelByName
getChannelMessages
getCompletedStepNodeIds
getConcurrentContext
getContextSnapshotsBySessionId
getContextSnapshotsByTaskId
getContextSummaryByTaskId
getCredentialLabels
getCurrentStepForNode
getDailySpendForAgent
getDailySpendForUser
getDailySpendGlobal
getDashboardCostSummary
getDependentTasks
getDueScheduledTasks
getDueWaitStates
getExpiredPendingApprovals
getFavoriteItemIdSet
getIdleWorkersWithCapacity
getInboxMessageById
getInboxSummary
getInjectableGlobalConfigs
getInstanceActivity
getKeyCostSummary
getKeyStatuses
getKv
getLastReadAt
getLastRunStart
getLastSuccessfulRun
getLatestPageBySlug
getLatestStepForNode
getLiveAgentCounts
getLogsByAgentId
getLogsByEventType
getLogsByTaskId
getLogsByTaskIdAndEventType
getLogsByTaskIdChronological
getMcpServerById
getMcpServerByName
getMentionsForAgent
getMessageById
getMetric
getMetricBySlug
getMetricVersion
getMetricVersions
getOfferedTasksForAgent
getPage
getPageBySlug
getPageVersion
getPageVersions
getPendingEventWaitNames
getPendingSteeringForAgent
getPendingSteeringForTask
getPendingWaitsByEvent
getPricingRows
getPromptTemplateById
getPromptTemplateHistory
getPromptTemplates
getReadyAgentCounts
getRecentBudgetRefusalNotifications
getRecentCompletedCount
getRecentFailedCount
getRecentFailedTasks
getResolvableDeferralOutcomes
getResolvedConfig
getRetryableSteps
getRootTaskChain
getRunningScriptRuns
getScheduledTaskById
getScheduledTaskByName
getScheduledTasks
getScriptRun
getScriptRunByIdempotencyKey
getScriptRunJournalStep
getServiceByAgentAndName
getServiceById
getServicesByAgentId
getSessionCostSummary
getSessionCostsByAgentId
getSessionCostsByTaskId
getSessionCostsFiltered
getSessionLogsBySession
getSessionLogsByTaskId
getSkillById
getSkillByName
getSkillFile
getSkillFiles
getSlackDelegationActivatedAt
getSlackMessageByChannelTs
getSlackOutcomeMessage
getSlackRenderV2ActivatedAt
getSlackTasksInThread
getSlackTreeMessage
getSlackTreeMessageByThread
getSlackTreeMessages
getStaleApprovalRequests
getStalePinnedResumes
getStaleUnassignedAffinityTasks
getStalledInProgressTasks
getSteeringMessageById
getSteeringMessagesForTask
getStepByIdempotencyKey
getStepCountForNode
getStuckApprovalRuns
getStuckWaitRuns
getStuckWorkflowRuns
getSwarmConfigById
getSwarmConfigLookupById
getSwarmConfigs
getSwarmMetrics
getSwarmRepoById
getSwarmRepoByName
getSwarmRepoByUrl
getSwarmRepos
getSystemDefaultSkills
getTaskAttachments
getTaskByWorkflowRunStepId
getUnassignedPoolTasks
getUnassignedTaskIds
getUnassignedTaskIdsForAgent
getUnassignedTasksCount
getUnreadInboxMessages
getUnreadMessages
getUserById
getWaitStateById
getWaitStateByStepId
getWorkflow
getWorkflowRun
getWorkflowRunStep
getWorkflowRunStepsByRunId
getWorkflowVersion
getWorkflowVersions
getWorkflowsByScheduleId
hasBudgetRefusalNotificationToday
hasFirstCompletedTask
hasPendingSteering
heartbeatActiveSession
incrKv
incrementPageViewCount
insertActiveSession
insertAssetKeyHistory
insertPricingRow
insertTaskAttachment
insertTaskAttachmentRow
installMcpServer
installSkill
installSystemDefaultSkillsForAgent
isPendingSlackMessage
isSettledSlackMessage
isSlackThreadAwaitingHuman
kvJsonFieldConditions
kvPrefixCondition
kvPrefixUpperBound
listAllMetrics
listAllPages
listApprovalRequests
listAssetSummaries
listCancelledApprovalRequestsForRun
listCancelledApprovalRequestsForStep
listFavorites
listInboxState
listKv
listMcpServers
listMetricsByAgent
listPagesByAgent
listRecentSessions
listScriptRunJournalSteps
listScriptRuns
listSkillFileManifest
listSkills
listSlackThreadsAwaitingHuman
listTaskTemplates
listUserFavorites
listWorkflowRuns
listWorkflowRunsPage
listWorkflows
literalPrefixPattern
logRoutingDecisionFailure
markInboxMessageDelegated
markInboxMessageRead
markInboxMessageResponded
markKeyRateLimited
markSlackDeferralResolved
markSlackTreeRendered
markSteeringDelivered
markSteeringHandled
markSteeringPromoted
markTaskSlackReplySent
maskSecrets
mergeRateLimitWindowTelemetry
moveAssetKey
moveTaskFromBacklog
moveTaskToBacklog
normalizeSkillFileInput
normalizeSkillFilePath
noteSlackOutcomeDeliveryFailure
parseAttachmentCapabilities
parseJsonColumn
parseRateLimitWindowsJson
postMessage
previewText
promoteAbandonedDraftTasks
promoteDraftTask
pullRequestKey
quoteSqlIdentifier
reassociateSessionLogs
reconcileTaskPullRequestAttachments
recordBudgetRefusalNotification
recordInlineScriptRun
recordKeyAuthFailure
recordKeyRateLimitWindows
recordKeyUsage
recordSlackMessage
recordTaskPullRequestAttachments
refreshDraftTaskLease
refreshEstimatedClaudePlan
rejectTask
releaseApprovalCancellationNotificationClaim
releaseMentionProcessing
releaseStaleMentionProcessing
releaseStaleOfferedTasksForOfflineAgents
releaseStaleProcessingInbox
releaseStaleReviewingTasks
releaseTask
replaceTaskAttachment
reserveSlackMessage
resetPromptTemplateToDefault
resolveApprovalRequest
resolvePromptTemplate
resolveWaitState
rowToAgentLog
rowToAgentMcpServer
rowToAgentSkill
rowToApiKeyStatus
rowToAppVersion
rowToApprovalRequest
rowToAssetKeyMapping
rowToBudget
rowToBudgetRefusalNotification
rowToChannel
rowToChannelActivityCursor
rowToChannelMessage
rowToContextSnapshot
rowToInboxItemState
rowToInboxMessage
rowToMcpServer
rowToMcpServerWithInstall
rowToMetric
rowToMetricSummary
rowToMetricVersion
rowToPage
rowToPageSummary
rowToPageVersion
rowToPricingRow
rowToPromptTemplate
rowToPromptTemplateHistory
rowToScheduledTask
rowToScheduledTaskSummary
rowToScriptRun
rowToScriptRunJournalEntry
rowToScriptRunListItem
rowToService
rowToSessionCost
rowToSessionLog
rowToSkill
rowToSkillFile
rowToSkillWithInstall
rowToSlackMessage
rowToSteeringMessage
rowToSwarmConfig
rowToSwarmRepo
rowToTaskAttachment
rowToTaskTemplate
rowToUser
rowToUserFavorite
rowToWaitState
rowToWorkflow
rowToWorkflowSummary
rowToWorkflowVersion
scriptRunUpdateSets
searchSkills
setApiKeyName
setApiKeyPlan
setBudgetRefusalFollowUpTaskId
setFavorite
setSlackMessageTracking
setUserFavorite
stringifyAttachmentCapabilities
sweepExpiredKv
sweepExpiredKvPrefix
taskContextForTelemetry
toggleAgentSkill
uninstallMcpServer
uninstallSkill
updateActiveSessionProviderSessionId
updateAgentName
updateAgentProfile
updateApprovalCancellationNotificationClaim
updateApprovalRequestNotifications
updateMcpServer
updateMetric
updatePage
updateReadState
updateScheduledTask
updateScriptRun
updateScriptRunGuarded
updateScriptRunIfNotTerminal
updateScriptRunIfRunning
updateServiceStatus
updateSkill
updateSlackMessageRecord
updateSwarmRepo
updateTaskVcs
updateUser
updateWorkflow
updateWorkflowRun
updateWorkflowRunStep
upsertAssetKeyMapping
upsertBudget
upsertChannelActivityCursor
upsertInboxState
upsertKv
upsertPromptTemplate
upsertScriptRunJournalStep
upsertService
upsertSkillFile
upsertSkillFileUnchecked
upsertSkillFiles
upsertSwarmConfig
withFavoriteFlags`.split("\n");

// The facade is read as text below, so `bun test --changed` (the pull-request scope) cannot see the
// dependency: an edit to src/be/db.ts alone would skip this guard until the merge queue's full run
// failed it. The side-effect import above puts db.ts in this file's import graph.
test("db.ts gains no new top-level bodies; new db code lives in src/be/db/<domain>/", async () => {
  const facade = await Bun.file(new URL("../be/db.ts", import.meta.url)).text();
  const frozen = new Set(frozenFacadeBodies);
  const added = topLevelBodies(facade)
    .filter((name) => !frozen.has(name))
    .map(
      (name) =>
        `${name}: new top-level body in src/be/db.ts. Move it to src/be/db/<domain>/ and re-export it from db.ts.`,
    );
  expect(added).toEqual([]);
});

test(
  "fresh facade import registers deferred task-write dependencies and preserves their effects",
  async () => {
    const source = `
    import { expect } from "bun:test";
    import * as db from "./src/be/db";
    import { telemetry } from "./src/telemetry";
    const events = [];
    telemetry.taskEvent = (event, props) => events.push({ event, props });
    db.initDb(":memory:");
    const agentId = "bbbb0000-0000-4000-8000-000000000004";
    await db.createAgent({ id: agentId, name: "Fresh process", isLead: false, status: "idle" });
    const parent = await db.createTask(agentId, "parent");
    const child = await db.createTaskExtended("dependent", { agentId, dependsOn: [parent.id] });
    await db.getDbClient().run("UPDATE agent_tasks SET priority = 100 WHERE id = ?", [child.id]);
    expect((await db.getPendingTaskForAgent(agentId)).id).toBe(parent.id);
    await db.updateTaskClaudeSessionId(parent.id, "fresh-session", "codex", {}, undefined, "codex", { version: 3 });
    const steer = await db.createSteeringMessage({ taskId: parent.id, body: "continue afterwards", mode: "queue", source: "mcp", createdByKind: "agent", createdByAgentId: agentId });
    await db.completeTask(parent.id, "https://github.com/desplega-ai/agent-swarm/pull/1455");
    expect((await db.getTaskAttachments(parent.id)).some(a => a.url === "https://github.com/desplega-ai/agent-swarm/pull/1455")).toBe(true);
    expect((await db.getSteeringMessageById(steer.id)).promotedTaskId).toBeTruthy();
    expect((await db.getLogsByTaskId(parent.id)).some(l => l.newValue === "completed")).toBe(true);
    const failed = await db.createTask(agentId, "will fail");
    const blocked = await db.createTaskExtended("cascade", { agentId, dependsOn: [failed.id] });
    await db.failTask(failed.id, "failure");
    expect((await db.getTaskById(blocked.id)).status).toBe("failed");
    for (let i = 0; i < 5; i++) await Bun.sleep(0);
    const completedEvents = events.filter(e => e.event === "completed" && e.props.taskId === parent.id);
    expect(completedEvents).toHaveLength(1);
    expect(completedEvents[0].props.provider).toBe("codex");
    expect(completedEvents[0].props.harnessVersion).toBe("3");
    db.closeDb();
    console.log("task-write-initialization-ok");
  `;
    const child = await runChild([process.execPath, "--eval", source], {
      cwd: new URL("../../", import.meta.url).pathname,
      env: {
        ...process.env,
        SECRETS_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        AGENT_SWARM_TELEMETRY_DISABLED: "1",
      },
    });
    expectChildOk(child, "fresh task-write facade initialization");
    expect(child.stdout).toContain("task-write-initialization-ok");
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);
