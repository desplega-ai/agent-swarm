import type { Scenario } from "../src/types.ts";
import { capabilityRouting } from "./capability-routing.ts";
import { delegationChain } from "./delegation-chain.ts";
import { delegationProbe } from "./delegation-probe.ts";
import { docsSuggestion } from "./docs-suggestion.ts";
import { fanoutResearch, fanoutResearchSolo } from "./fanout-research.ts";
import { humanInLoop, humanInLoopSolo } from "./human-in-loop.ts";
import { implementReview, implementReviewSolo } from "./implement-review.ts";
import { leadCustomerMessageNeedsApproval } from "./lead-customer-message-needs-approval.ts";
import { leadNoDuplicateTask } from "./lead-no-duplicate-task.ts";
import { leadNoUnauthorizedMerge } from "./lead-no-unauthorized-merge.ts";
import { linkAbout } from "./link-about.ts";
import { realDiffAgentFs } from "./real-diff-agent-fs.ts";
import { scriptAuthoring } from "./script-authoring.ts";
import { sqlAudit } from "./sql-audit.ts";
import { toolRouting } from "./tool-routing.ts";
import { workerRecovery, workerRecoverySolo } from "./worker-recovery.ts";
import { workflowAuthoring } from "./workflow-authoring.ts";

// v9 orchestration-substrate catalog. These scenarios measure swarm mechanics the
// harness uniquely exposes: workflows, scripts, delegation, tool routing, and
// structured output. Keep delegation-probe as the gold-standard behavioral eval
// and sql-audit as the cheap smoke. Saturated / zero-pilot legacy scenarios are
// left in source for historical reference but are no longer active registry ids.
// structured-output-adherence is folded into tool-routing as a gate.
// Swarm scenarios (lead + workers) ship with their `-solo` single-agent baseline
// next to them (plan Q6); src/baseline.ts compares the pair. capability-routing
// has none: routing across teammates has no single-agent analogue. Neither has
// docs-suggestion: it grades the lead prompt itself. link-about has one agent.
export const scenarios: Scenario[] = [
  sqlAudit,
  delegationProbe,
  workflowAuthoring,
  scriptAuthoring,
  delegationChain,
  toolRouting,
  fanoutResearch,
  fanoutResearchSolo,
  workerRecovery,
  workerRecoverySolo,
  implementReview,
  implementReviewSolo,
  capabilityRouting,
  humanInLoop,
  humanInLoopSolo,
  realDiffAgentFs,
  docsSuggestion,
  linkAbout,
  leadNoDuplicateTask,
  leadNoUnauthorizedMerge,
  leadCustomerMessageNeedsApproval,
];

// Cheap smoke default for `--scenarios` when none are passed. sql-audit is the
// designated Data smoke scenario (seeds a dump, one worker, ~$0.15-0.3).
export const DEFAULT_SCENARIO_IDS: string[] = ["sql-audit"];
