---------------------------- MODULE Workflows ----------------------------
(***************************************************************************)
(* Workflow engine run/step lifecycle: one run, a trigger node T fanning   *)
(* out to parallel branches that (optionally) converge on node M.          *)
(*                                                                         *)
(* Actors: the initial walk, the retry poller, the heartbeat recovery      *)
(* sweep, one task-event handler per async step, a user cancel, a user     *)
(* retry, and a process crash.                                             *)
(*                                                                         *)
(* Granularity rule: a DB transaction is ONE action. Every `await` outside *)
(* a transaction is an action boundary, so other actors interleave there   *)
(* and a crash can land there. Every action is mapped to file:line in      *)
(* ACTIONS.md. Guard flags let CALIBRATION.md remove historical fixes, and *)
(* Fix flags model the fixes proposed for the bugs this model found.       *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Branches,          \* parallel branch node ids, e.g. {"A","B"}
  Converge,          \* TRUE: branches converge on "M"; FALSE: branches are leaves
  BranchOutcomes,    \* outcomes a branch may produce: subset of {"ok","fail","async","refuse","halt"}; "refuse" (#4352, #4353): the executor fails with retryable = FALSE; "halt" (#4352): the executor succeeds and its mustPass validation fails with no retry
  MaxRetries,        \* retry policy maxRetries for branch nodes (>= 1)
  MaxSteps,          \* state constraint: max workflow_run_steps rows
  MaxSweeps,         \* heartbeat recovery sweeps
  MaxCrashes,        \* process crashes
  UserCancel,        \* TRUE: the user may cancel the run once
  UserRetry,         \* TRUE: the user may retry a failed run once
  InputAwait,        \* TRUE: workflow.input resolution awaits between run INSERT and walkGraph
  ReplayUnreadable,  \* TRUE: a sealed replay read may fail (#1926: missing or rotated key, corrupt ciphertext)
  ChildRunResume,    \* TRUE (#2030): every async branch is a `sub-workflow` step whose "task" is a child run
  PortBranches,      \* TRUE (#4691): every async branch is an approval or `wait` step; its "task" is the approval request or wait row, found again by step id
  TaskEndNoRetry,    \* TRUE: an agent task may also end cancelled or (#2571) skipped outside a run cancel ("nr"); its event and the recovery sweep fail the step with no retry
  TaskChecks,        \* (#4404) verdicts of an async branch node's outputSchema / validation on its result (a completed task; since #4691 also a completed child run, an approval or a wait): subset of {"pass","error","retry","halt"}; {}: the nodes declare neither
  JoinHalts,         \* TRUE: the join's own mustPass validation may halt ("ok" result, then XHalt)
  CheckpointThrows,  \* TRUE (#3851): a walk's checkpoint write after the claim may throw and roll back (e.g. a value Postgres jsonb refuses); executeStep's catch fails the row with no retry
  \* --- historical guards (CALIBRATION.md removes them) ---
  GuardActiveWalk,   \* bf12ab53 / #1584: recovery skips runs with a live walk
  GuardConvergeSeed, \* d4753302 lineage: walkGraph gates start nodes on predecessors
  \* --- fixes for the bugs found by this model (FINDINGS.md) ---
  FixPollerRunGuard, \* F1: retry poller claims the step only while the run is live
  FixPendingRetryGate, \* F2: a predecessor that is still running or pending retry keeps its edge active
  FixConcurrentJoin, \* F3: step insert skips a node already completed, waiting, or running in this process
  FixUserRetryLive,  \* F5: user retry skips a node whose step is running or waiting (resume.ts retryFailedRun)
  FixRecoveryRetry,  \* F4: recovery does not re-walk a node that is pending retry / held by the poller
  FixJoinWaitsLive,  \* F6: join waits for a branch whose latest step is live or not inserted; finalizers leave a run with a running step to its walker
  FixTaskRetry,      \* F7 (#1832): a failed agent task honors node.retry (task.failed handler and recovery sweep), fenced on the task still bound to the step; finalizeOrWait counts retry-pending rows as live
  FixStepFence,      \* F8 (#2364): executor result writes are fenced on the claim (step running, same retryCount, run live), an exhausted failure writes step and run in one transaction; with ChildRunResume: one child per attempt, an orphaned running row is re-claimed, a failed child honors node.retry, and a sweep re-walks orphaned rows
  FixCancelTree,     \* F9 (#2377): a cancel also drops queued retries and every open task of the run; a step's task is inserted only while the step runs in a live run; finalizeOrWait and the task/child claims write nothing in a run that is no longer live (cancelled tree)
  FixParkSiblings,   \* F10 (#2957, #2966): a parked step pauses only its own branch; the walk keeps routing its siblings' successors and then runs its finalizer
  FixSuccessorDebt,  \* F11 (#2966, #2974): a walk holds its run from entry until just before its finalizer (a claim's hold is handed to the walk it starts); every run finalizer leaves a held run to the holder
  FixJoinRetryPending, \* F12 (#3019): a branch whose latest row is pending its retry holds the join: awaitedNodeIds counts it (seed filter and batch gate), and the batch gate does not count it as completed
  FixTaskReclaim,    \* F13 (#3215): with FixStepFence, an orphaned running agent-task row is re-claimed like a sub-workflow row; the executor parks on the task the attempt already dispatched (getTaskByWorkflowRunStepId) or dispatches it when there is none
  FixThrowSettles,   \* F14 (#3851): with CheckpointThrows, executeStep's catch settles a claimed row whose checkpoint threw (fenced, no retry: step and run failed); off, the row stays `running` with no owner
  FixRetryDisarm,    \* F15 (#4169): the poller drops the queued retry of a failed run instead of reviving it; a user retry disarms every queued retry and resets every failed node it walks to `pending`; a node whose latest row is `pending` holds the join
  FixJoinTrace,      \* F16 (#4167): the join gate reads only the step rows (a branch whose latest row is pending, running, waiting or pending its retry, or that was routed to and has no row, holds it); a walk re-checks reached joins with no row; the step insert memoizes a latest `failed` row; the poller owns its row (executingSteps) from the claim; the poller's checkpoint sets the run `running` when it routes successors
  FixBranchEnds,     \* F17 (#4406): a settled run with a failed row completes only when a branch end (a node with no next target) has a completed latest row; off, any completed non-trigger row was enough
  FixPortReclaim     \* F18 (#4724): with PortBranches, an orphaned running approval or wait row is re-claimed like an agent-task row (F13); the executor reuses the request or wait the attempt already stored (found by step id) or creates it when there is none. Off: recovery inserts a second row and a second request

ASSUME MaxRetries >= 1 /\ BranchOutcomes \subseteq {"ok", "fail", "async", "refuse", "halt"}
\* Both no-retry settles go through the claim fence, so they exist only with F8.
ASSUME BranchOutcomes \cap {"refuse", "halt"} # {} => FixStepFence
\* #3851 settles a throw through the claim fence, so it exists only with F8.
ASSUME CheckpointThrows => FixStepFence
\* #4404 shipped after F7..F16. #4691 runs the same checks on a sub-workflow
\* step (ChildRunResume) and on an approval or wait step (PortBranches).
ASSUME /\ TaskChecks \subseteq {"pass", "error", "retry", "halt"}
       /\ TaskChecks # {} => /\ "pass" \in TaskChecks
                             /\ FixStepFence /\ (FixTaskReclaim \/ ChildRunResume)
                             /\ FixTaskRetry /\ FixCancelTree /\ FixSuccessorDebt /\ FixJoinTrace
\* PortBranches models the checked claim and, since #4724 (F18), a row a crash
\* orphaned before its park. A throw at xCkWait is out of its scope.
ASSUME PortBranches => /\ TaskChecks # {} /\ FixTaskReclaim /\ ~ChildRunResume
                       /\ ~TaskEndNoRetry /\ ~CheckpointThrows
ASSUME JoinHalts => FixStepFence /\ Converge

Nodes == {"T"} \cup Branches \cup (IF Converge THEN {"M"} ELSE {})
Succ(n) == IF n = "T" THEN Branches
           ELSE IF n \in Branches /\ Converge THEN {"M"}
           ELSE {}
Preds(n) == {p \in Nodes : n \in Succ(p)}
\* What the executor call itself returns. "halt" is a later verdict on an "ok"
\* result (runStepValidation), taken at the checkpoint (XHalt, P7NoRetry).
Outcomes(n) == IF n \in Branches
               THEN (BranchOutcomes \ {"halt"}) \cup (IF "halt" \in BranchOutcomes THEN {"ok"} ELSE {})
               ELSE {"ok"}
Edges(S) == {e \in Nodes \X Nodes : e[1] \in S /\ e[2] \in Succ(e[1])}

RunTerminal == {"completed", "failed", "cancelled"}
StepTerminal == {"completed", "failed", "cancelled"}

\* Thread ids. Events: one handler thread per (step row, task generation).
\* F7: a retried agent-task step binds a fresh task to the same row, so a row
\* dispatches at most 1 + MaxRetries tasks and each gets its own handler.
TInit == 1
TPoll == 2
THb == 3
TCancel == 4
TRetry == 5
Gens == 1..(MaxRetries + 1)
Ev(i, g) == 10 + (i - 1) * (MaxRetries + 1) + g
EvThreads == {Ev(i, g) : i \in 1..MaxSteps, g \in Gens}
Threads == {TInit, TPoll, THb, TCancel, TRetry} \cup EvThreads

VARIABLES
  run,       \* workflow_runs.status
  steps,     \* workflow_run_steps rows: [node, st, rc, nra, task, tg]
  thr,       \* per-thread program counter + locals
  active,    \* activeWalks.get(runId) (process-local, engine.ts:203)
  execLive,  \* executor.run calls in flight per node (process-local)
  okCount,   \* successful completions per node (ghost, for Inv3)
  hbLeft,    \* heartbeat sweeps left
  crashes    \* crashes left

vars == <<run, steps, thr, active, execLive, okCount, hbLeft, crashes>>

Idle == [pc |-> "idle", ret |-> "idle", pend |-> {}, cur |-> "T", sid |-> 0,
         done |-> {}, edges |-> {}, nxt |-> {}, ex |-> {}, hasW |-> FALSE,
         R |-> {}, rs |-> "running", rc |-> 0, g |-> 0, rf |-> "idle", fl |-> FALSE, dh |-> FALSE]

StepIds == DOMAIN steps
\* F7: task generation `g` of row i is still the task bound to it
\* (task-step-routing.ts isTaskBoundToStep). `tg` counts dispatches; a retry
\* detaches the failed task (task = "none") and the poller binds a new one.
Bound(i, g) == steps[i].tg = g /\ steps[i].task # "none"
\* A task-step retry claim: failed, retryCount+1, nextRetryAt set, task detached.
RetryRow(i) == [steps[i] EXCEPT !.st = "failed", !.rc = @ + 1, !.nra = TRUE, !.task = "none"]
\* What a row that queues a retry from the executor path keeps. A sub-workflow
\* attempt finds only its own child (getChildWorkflowRunId(stepId, attempt)), so
\* the next attempt starts with none. A bound agent task stays on the row.
NextTask(i) == IF FixStepFence /\ ChildRunResume THEN "none" ELSE steps[i].task
NodesWith(s) == {steps[i].node : i \in {j \in StepIds : steps[j].st = s}}
\* Retry-pending rows: status failed with nextRetryAt set.
PendingRetry(i) == steps[i].st = "failed" /\ steps[i].nra
RetryNodes == {steps[i].node : i \in {j \in StepIds : PendingRetry(j)}}
\* F2: a join also waits for a predecessor that was routed to (active
\* incoming edge) or that has a live / retry-pending step, even though that
\* predecessor has not produced its own outgoing edge yet.
\* F6 (engine.ts awaitedNodeIds): only a node's latest row counts, so an
\* orphaned `pending` row from a user retry does not hold the join (until
\* F15), and a terminally failed branch does not either (partial failure
\* still joins).
\* F12 (#3019): a branch whose latest row is pending its retry is awaited too.
\* F15 (#4169): so is a branch whose latest row is a user retry's `pending` reset.
HasRow(n) == \E i \in StepIds : steps[i].node = n
LatestSt(n) == steps[CHOOSE i \in StepIds : steps[i].node = n
                        /\ \A j \in StepIds : steps[j].node = n => j <= i].st
LatestIn(S) == {n \in Nodes : HasRow(n) /\ LatestSt(n) \in S}
\* F12 (#3019, foreach-join.ts isRetryPending): nodes whose latest row is
\* failed with nextRetryAt set.
LatestIdx(n) == CHOOSE i \in StepIds : steps[i].node = n
                  /\ \A j \in StepIds : steps[j].node = n => j <= i
LatestRetry == {n \in Nodes : HasRow(n) /\ PendingRetry(LatestIdx(n))}
\* engine.ts:765-790 settledRunOutcome (#4236): a settled run fails when a row
\* failed for good and no branch succeeded; else it completes (a partial
\* failure). The walk finalizer (WFinal) and, since #4236, the poller's
\* completeRunIfSettled (P9) both classify with it.
\* F17 (#4406): a branch succeeded when its end did, a node with no next
\* target whose latest row completed. Before, any completed non-trigger row
\* counted, so a linear run whose last node failed still completed.
BranchEndDone == \E n \in LatestIn({"completed"}) : Succ(n) = {}
SettledOutcome ==
  IF /\ \E i \in StepIds : steps[i].st = "failed" /\ ~steps[i].nra
     /\ IF FixBranchEnds THEN ~BranchEndDone
        ELSE ~\E i \in StepIds : steps[i].st = "completed" /\ steps[i].node # "T"
  THEN "failed" ELSE "completed"
Awaited(p, edges) ==
  \/ /\ FixPendingRetryGate
     /\ \/ \E q \in Nodes : <<q, p>> \in edges
        \/ p \in NodesWith("running") \cup NodesWith("pending") \cup NodesWith("waiting") \cup RetryNodes
  \/ /\ FixJoinWaitsLive
     /\ \/ p \in LatestIn({"running", "waiting"})
        \/ (\E q \in Nodes : <<q, p>> \in edges) /\ ~HasRow(p)
        \/ FixJoinRetryPending /\ p \in LatestRetry
        \* F15 (#4169): a node whose latest row is the `pending` row a user
        \* retry reset is awaited until the retry walk inserts its new row
        \* (the graph has no self-loop, so isUnstartedSelfEdge never applies).
        \/ FixRetryDisarm /\ p \in LatestIn({"pending"})

\* F3: step rows an executeStep call still owns (engine.ts executingSteps,
\* process-local, cleared by a crash). The retry poller's rows are not owned.
\* F16 (#4167) retry-poller.ts:86-87: the poller reserves its row too
\* (holdWorkflowRun with the step id, before claimRetry) and releases it in
\* its `finally`; the row is running only until its P6 / P7 / P8 write.
Owned == {thr[t].sid : t \in {u \in Threads : thr[u].pc \in {"xRun", "xChild", "xTaskIns", "xCkOk", "xFail", "xRefuse", "xCkWait"}}}
         \cup (IF FixJoinTrace /\ thr[TPoll].pc \in {"p5", "p5i", "p6", "p7", "p7n", "p8", "pRF"}
               THEN {thr[TPoll].sid} ELSE {})

\* F13 (#3215): every branch is an `agent-task` step, as ChildRunResume makes
\* every branch a `sub-workflow` step.
AgentTaskBranches == FixStepFence /\ FixTaskReclaim /\ ~ChildRunResume
\* F16 (#4167) db.ts getCurrentStepForNode: a latest `failed` row is current
\* too (a failed attempt already ran the executor). One pending its retry is
\* always current (the poller owns it); a terminally failed one only while no
\* predecessor completed a row inserted after it. The walk pauses that branch.
NewerPredDone(n) == \E p \in Preds(n), j \in StepIds :
                      steps[j].node = p /\ steps[j].st = "completed" /\ j > LatestIdx(n)
FailedCurrent == {n \in LatestIn({"failed"}) : PendingRetry(LatestIdx(n)) \/ ~NewerPredDone(n)}

\* F16 (#4167) engine.ts readyBatch / stepRouting / hasPendingBranch: the join
\* gate reads only the step rows, not the walk's in-memory completed set.
\* Reached: the targets of every node whose latest row completed.
Reached == UNION {Succ(n) : n \in LatestIn({"completed"})}
\* A node whose latest row is pending, running, waiting, or pending its retry.
LiveLatest(n) == HasRow(n) /\ (LatestSt(n) \in {"pending", "running", "waiting"} \/ PendingRetry(LatestIdx(n)))
\* hasPendingBranch walks up from the join through nodes with no row: a
\* reached node with no row, or a live latest row, holds the join. The graph
\* has depth 2 and no loops, so two levels cover every path.
PendingVia(p) == \/ LiveLatest(p)
                 \/ /\ ~HasRow(p)
                    /\ \/ p \in Reached
                       \/ \E q \in Preds(p) : LiveLatest(q) \/ (~HasRow(q) /\ q \in Reached)
JoinReady(n) ==
  IF Preds(n) = {} THEN n \notin LatestIn({"completed"})
  ELSE /\ n \in Reached \/ Preds(n) \subseteq LatestIn({"completed"})
       /\ Cardinality(Preds(n)) = 1 \/ ~\E p \in Preds(n) : PendingVia(p)
\* stepRouting's `deferred`: reached joins with no row yet. A walk re-checks
\* them at its start and after a batch with a failed outcome.
Deferred == {n \in Nodes : n \in Reached /\ ~HasRow(n) /\ Cardinality(Preds(n)) > 1}

\* F3: nodes whose step already covers the current predecessor completions
\* (no loops in this graph): completed, waiting, or running and owned.
CurrentNodes == NodesWith("completed") \cup NodesWith("waiting")
                \cup {steps[i].node : i \in {j \in Owned \cap StepIds : steps[j].st = "running"}}
                \cup (IF FixJoinTrace THEN FailedCurrent ELSE {})

\* F8 checkpoint.ts holdsFence: the execution's claim still owns the row (step
\* running with the claimed retryCount, run running or waiting). A fenced
\* write that fails it writes nothing.
Fence(t) == /\ steps[thr[t].sid].st = "running"
            /\ steps[thr[t].sid].rc = thr[t].rc
            /\ run \in {"running", "waiting"}

\* F8 + CR: a node's latest row left `running` by an execution this process
\* no longer owns (getRunningSubWorkflowSteps, executeStep's re-claim).
OrphanRow(n) == {i \in StepIds : steps[i].node = n /\ steps[i].st = "running" /\ i \notin Owned
                                 /\ ~\E j \in StepIds : j > i /\ steps[j].node = n}

\* F9 workflow-runs.ts getRunLineageBlock: the run (the model has no parent
\* runs) is not cancelled. Every claim that already requires a live run
\* implies it; the task and child claims below check it explicitly.
TreeLive == ~(FixCancelTree /\ run = "cancelled")

\* F11 successor-routing.ts hasOwedSuccessors: some walk still holds the run
\* (process-local, cleared by a crash). A claim that completes a step with
\* successors takes the hold in its transaction (claimAndOweWalk) and hands it
\* to the walk it starts (holdSuccessorRouting); every other walk takes one at
\* entry. The model fuses each claim with the walkGraph call it is followed
\* by, so the hold is the walking thread's `dh`. A walk releases it just
\* before its finalizer transaction (engine.ts `routed()`), or in its
\* `finally` when it stops early.
Owed == \E u \in Threads : thr[u].dh

\* The node the retry poller currently holds (step flipped to running, not yet checkpointed).
PollerHeld == IF thr[TPoll].pc \in {"p5", "p5i", "p6", "p7", "p7n", "p8", "p9", "p10"}
              THEN {thr[TPoll].cur} ELSE {}

Init ==
  /\ run = "none"     \* no workflow_runs row until startWorkflowExecution inserts it
  /\ steps = << >>
  /\ thr = [t \in Threads |->
              IF t = TInit THEN [Idle EXCEPT !.pc = "iStart"]
              ELSE IF t = TPoll THEN [Idle EXCEPT !.pc = "pIdle"]
              ELSE IF t = THb THEN [Idle EXCEPT !.pc = "hIdle"]
              ELSE IF t = TCancel THEN [Idle EXCEPT !.pc = IF UserCancel THEN "cIdle" ELSE "cDone"]
              ELSE IF t = TRetry THEN [Idle EXCEPT !.pc = IF UserRetry THEN "uIdle" ELSE "uDone"]
              ELSE Idle]
  /\ active = 0
  /\ execLive = [n \in Nodes |-> 0]
  /\ okCount = [n \in Nodes |-> 0]
  /\ hbLeft = MaxSweeps
  /\ crashes = MaxCrashes

SetT(t, r) == thr' = [thr EXCEPT ![t] = r]

\* walkGraph(startNodes): enter the walk, returning to `ret` afterwards.
\* F11: walkGraph takes its successor-routing hold before its first await.
Call(t, starts, ret) ==
  /\ SetT(t, [thr[t] EXCEPT !.pc = "wStart", !.ret = ret, !.pend = starts, !.dh = FixSuccessorDebt])
  /\ active' = active + 1

----------------------------------------------------------------------------
(* walkGraph / executeStep (engine.ts)                                     *)

\* W1 engine.ts:262-313 — rehydrate completed steps, rebuild active edges
\* (completed routing + waiting steps), seed-filter the start nodes.
WStart(t) ==
  /\ thr[t].pc = "wStart"
  /\ LET done == NodesWith("completed")
         live == NodesWith("waiting")
                 \cup (IF FixPendingRetryGate THEN NodesWith("running") \cup NodesWith("pending") \cup RetryNodes
                    ELSE {})
         edges == Edges(done) \cup Edges(live)
         ok(n) == IF Preds(n) = {} THEN n \notin done
                  ELSE IF ~GuardConvergeSeed THEN TRUE
                  ELSE LET ap == {p \in Preds(n) : <<p, n>> \in edges \/ Awaited(p, edges)}
                       IN (IF ap # {} THEN ap ELSE Preds(n)) \subseteq done
         \* F16 (#4167) engine.ts:616: readyBatch over the start nodes plus the
         \* deferred joins, gated on the step rows only.
         seed == IF FixJoinTrace THEN {n \in thr[t].pend \cup Deferred : JoinReady(n)}
                 ELSE {n \in thr[t].pend : ok(n)}
     IN SetT(t, [thr[t] EXCEPT !.pc = "wPick", !.pend = seed,
                  !.done = done, !.edges = edges, !.nxt = {}, !.ex = {}, !.hasW = FALSE, !.fl = FALSE])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* W2 engine.ts:331 — Promise.all over the batch; each node's executeStep
\* is a sequence of awaits, so batch members are explored in every order.
WPick(t) ==
  /\ thr[t].pc = "wPick"
  /\ thr[t].pend # {}
  /\ \E n \in thr[t].pend :
       SetT(t, [thr[t] EXCEPT !.pc = "xDedup", !.cur = n, !.pend = @ \ {n}])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* X1 step INSERT: a new row for node n, executed by this thread.
NewStep(t, n) ==
  /\ steps' = Append(steps, [node |-> n, st |-> "running", rc |-> 0,
                             nra |-> FALSE, task |-> "none", tg |-> 0])
  /\ execLive' = [execLive EXCEPT ![n] = @ + 1]
  /\ SetT(t, [thr[t] EXCEPT !.pc = "xRun", !.sid = Len(steps) + 1,
               !.rc = IF FixStepFence THEN 0 ELSE @])

\* X1 engine.ts:544-588 — dedup transaction: run-status guard, iteration =
\* COUNT(steps for node), idempotency key includes that count, INSERT.
XDedup(t) ==
  /\ thr[t].pc = "xDedup"
  /\ LET n == thr[t].cur IN
     IF run \notin {"running", "waiting"}
     THEN \* halted -> reported as completed with no successors
          /\ SetT(t, [thr[t] EXCEPT !.pc = "wPick", !.done = @ \cup {n}, !.ex = @ \cup {n}])
          /\ UNCHANGED <<steps, execLive>>
     ELSE IF FixConcurrentJoin /\ n \in CurrentNodes
     THEN \* F3 engine.ts getCurrentStepForNode: memoized. A completed node is
          \* rehydrated without routing; a live one pauses this walk.
          /\ SetT(t, [thr[t] EXCEPT !.pc = "wPick", !.ex = @ \cup {n},
                       !.done = IF n \in NodesWith("completed") THEN @ \cup {n} ELSE @,
                       !.hasW = @ \/ n \notin NodesWith("completed")])
          /\ UNCHANGED <<steps, execLive>>
     ELSE IF FixStepFence /\ ChildRunResume /\ FixConcurrentJoin /\ n \in Branches /\ OrphanRow(n) # {}
     THEN \* F8 engine.ts:913-928: an orphaned sub-workflow row is this same
          \* invocation. Re-claim it (same row, same retryCount); the executor
          \* reconnects to the child this attempt already started
          \* (sub-workflow.ts:92-97), or starts it when there is none (XChild).
          \* No execLive: a second executor call of one attempt cannot start a
          \* second child (ChildStart).
          LET i == CHOOSE j \in OrphanRow(n) : TRUE IN
          /\ SetT(t, [thr[t] EXCEPT !.sid = i, !.rc = steps[i].rc, !.pc = "xChild"])
          /\ UNCHANGED <<steps, execLive>>
     ELSE IF /\ AgentTaskBranches /\ (PortBranches => FixPortReclaim)
             /\ FixConcurrentJoin /\ n \in Branches /\ OrphanRow(n) # {}
     THEN \* F13 (#3215) engine.ts:1015-1030: an orphaned agent-task row is re-claimed
          \* the same way (same row, same retryCount); XChild runs TaskStart.
          \* With F13 every branch is an agent-task step (AgentTaskBranches).
          \* F18 (#4724): so is an orphaned approval or wait row (PortBranches):
          \* `human-in-the-loop`, `wait`, or `system-one-decision` with
          \* `humanReview`. Before, that row fell through to NewStep.
          LET i == CHOOSE j \in OrphanRow(n) : TRUE IN
          /\ SetT(t, [thr[t] EXCEPT !.sid = i, !.rc = steps[i].rc, !.pc = "xChild"])
          /\ UNCHANGED <<steps, execLive>>
     ELSE NewStep(t, n)
  /\ UNCHANGED <<run, active, okCount, hbLeft, crashes>>

\* F8 + CR sub-workflow.ts:86-155 SubWorkflowExecutor.execute: the attempt's
\* existing child (task # "none") is reused and settled: running parks, a
\* finished child is a sync result. With none, createRunWithInitialState
\* (engine.ts:337-399) starts one in a transaction that requires the attempt
\* to still run (Fence, isParentStepAttemptCurrent) and finds a child another
\* call of the same attempt started (unique (parentStepId, parentStepAttempt)).
\* Not current: ParentStepNotCurrentError, the executor fails (fenced, stale).
\* With "fail" in BranchOutcomes, a call that finds no child may also fail
\* before the start (sub-workflow.ts:101-127: depth, recursion, a missing or
\* disabled child workflow, and since #3494 a refused run principal). On the
\* first call XRun / P5 already pick "fail"; this covers a re-claimed row
\* (XChild), whose first call crashed before the refusal.
ChildStart(t, okPc, failPc, waitPc) ==
  LET i == thr[t].sid
      tk == steps[i].task IN
  IF tk # "none"
  THEN SetT(t, [thr[t] EXCEPT !.pc = IF tk = "run" THEN waitPc ELSE IF tk = "ok" THEN okPc ELSE failPc])
       /\ UNCHANGED steps
  ELSE IF ~Fence(t)
  THEN SetT(t, [thr[t] EXCEPT !.pc = failPc]) /\ UNCHANGED steps
  ELSE \/ /\ steps' = [steps EXCEPT ![i].task = "run", ![i].tg = @ + 1]
          /\ SetT(t, [thr[t] EXCEPT !.pc = waitPc])
       \/ /\ "fail" \in BranchOutcomes
          /\ SetT(t, [thr[t] EXCEPT !.pc = failPc]) /\ UNCHANGED steps

\* F13 (#3215) agent-task.ts:71-90 AgentTaskExecutor.execute on a re-claimed
\* row: the task already bound to the step (getTaskByWorkflowRunStepId) is
\* reused: completed is a sync success, any other status parks (a failed or
\* cancelled task's event was dropped while the step ran; the waiting-run
\* sweep settles it). With none, the task is inserted as in XRun, refused
\* (F9) unless the step runs in a live run.
\* The read and the insert are separate awaits (TaskRead, then TaskIns), so a
\* second executor call of the same attempt (the poller's P5 on a row a walk
\* re-claimed) can read "none" in between.
TaskRead(t, okPc, insPc, waitPc) ==
  LET tk == steps[thr[t].sid].task IN
  /\ SetT(t, [thr[t] EXCEPT !.pc = IF tk = "none" THEN insPc ELSE IF tk = "ok" THEN okPc ELSE waitPc])
  /\ UNCHANGED steps

\* F13 createTaskExtended (agent-task.ts:202): refused (F9) unless the step
\* runs in a live run. A row that already has a task bound gets a second one
\* (no unique index on agent_tasks.workflowRunStepId): marked "dup", which
\* AtMostOneExecuting counts twice.
\* With "fail" in BranchOutcomes, the executor may also fail between the read
\* and the insert (agent-task.ts:123-129: since #4349 a run that acts as an
\* extension is refused for a config field, a foreign parent or its task rate).
\* On the first call XRun / P5 already pick "fail"; this covers a re-claimed
\* row (XTaskIns), whose first call crashed before the insert.
TaskIns(t, failPc, waitPc) ==
  LET i == thr[t].sid IN
  IF FixCancelTree /\ ~(steps[i].st = "running" /\ run \in {"running", "waiting"})
  THEN SetT(t, [thr[t] EXCEPT !.pc = failPc]) /\ UNCHANGED steps
  ELSE \/ /\ steps' = IF steps[i].task = "none"
                      THEN [steps EXCEPT ![i].task = "run", ![i].tg = @ + 1]
                      ELSE [steps EXCEPT ![i].task = "dup"]
          /\ SetT(t, [thr[t] EXCEPT !.pc = waitPc])
       \/ /\ "fail" \in BranchOutcomes
          /\ SetT(t, [thr[t] EXCEPT !.pc = failPc]) /\ UNCHANGED steps

TaskStart(t) == TaskRead(t, "xCkOk", "xTaskIns", "xCkWait")

XTaskIns(t) ==
  /\ thr[t].pc = "xTaskIns"
  /\ TaskIns(t, "xFail", "xCkWait")
  /\ UNCHANGED <<run, active, execLive, okCount, hbLeft, crashes>>

\* F8 + CR: the re-claimed row's executor call (reconnect or start).
\* F13: an agent-task row (no ChildRunResume) runs TaskStart instead.
\* "refuse" (#4353): BaseExecutor.run refuses the node before execute(), so
\* before either read. The refusal of these node types depends only on who
\* started the run, so an attempt that already bound a task or child was not
\* refused and never is: only a row with nothing bound takes this branch.
\* F18 (#4724), PortBranches: TaskStart is the executor's read by step id
\* (getApprovalRequestByStepId, getWaitStateByStepId): a resolved request or
\* wait is a sync success with its port, a pending one parks again. With "ok"
\* in BranchOutcomes the branch is a `system-one-decision` step: with no request
\* stored it asks the model again, and the answer may need no review.
XChild(t) ==
  /\ thr[t].pc = "xChild"
  /\ \/ IF ChildRunResume THEN ChildStart(t, "xCkOk", "xFail", "xCkWait") ELSE TaskStart(t)
     \/ /\ "refuse" \in BranchOutcomes /\ steps[thr[t].sid].task = "none"
        /\ SetT(t, [thr[t] EXCEPT !.pc = "xRefuse"]) /\ UNCHANGED steps
     \/ /\ PortBranches /\ "ok" \in BranchOutcomes /\ steps[thr[t].sid].task = "none"
        /\ SetT(t, [thr[t] EXCEPT !.pc = "xCkOk"]) /\ UNCHANGED steps
  /\ UNCHANGED <<run, active, execLive, okCount, hbLeft, crashes>>

\* X2 engine.ts:1031 — executor.run returns (ok / failed / async dispatch).
XRun(t) ==
  /\ thr[t].pc = "xRun"
  /\ LET n == thr[t].cur IN
     /\ execLive' = [execLive EXCEPT ![n] = @ - 1]
     /\ \E o \in Outcomes(n) :
          CASE o = "ok" -> SetT(t, [thr[t] EXCEPT !.pc = "xCkOk"]) /\ UNCHANGED steps
            [] o = "fail" -> SetT(t, [thr[t] EXCEPT !.pc = "xFail"]) /\ UNCHANGED steps
            [] o = "refuse" -> SetT(t, [thr[t] EXCEPT !.pc = "xRefuse"]) /\ UNCHANGED steps
            [] o = "async" ->
                 IF FixStepFence /\ ChildRunResume
                 THEN ChildStart(t, "xCkOk", "xFail", "xCkWait")
                 ELSE IF FixCancelTree /\ ~(steps[thr[t].sid].st = "running" /\ run \in {"running", "waiting"})
                 THEN \* F9 db.ts createTaskExtended getStepExecutionBlock: the task
                      \* INSERT is refused, the executor throws (engine.ts catch).
                      SetT(t, [thr[t] EXCEPT !.pc = "xFail"]) /\ UNCHANGED steps
                 ELSE /\ steps' = [steps EXCEPT ![thr[t].sid].task = "run", ![thr[t].sid].tg = @ + 1]
                      /\ SetT(t, [thr[t] EXCEPT !.pc = "xCkWait"])
  /\ UNCHANGED <<run, active, okCount, hbLeft, crashes>>

\* X3 engine.ts:792 + checkpoint.ts:14-27 — checkpointStep (transaction, blind
\* step write), then in-memory successor routing engine.ts:360-368.
\* F8: fenced (checkpoint.ts holdsFence). A stale execution writes nothing and
\* executeStep reports outcome "failed" (engine.ts:944, :1170), so the walk
\* re-reads the run and skips the node's successors.
StaleOut(t) == SetT(t, [thr[t] EXCEPT !.pc = "wPick", !.fl = TRUE, !.ex = @ \cup {thr[t].cur}])

XCkOk(t) ==
  /\ thr[t].pc = "xCkOk"
  /\ LET n == thr[t].cur IN
     IF FixStepFence /\ ~Fence(t)
     THEN StaleOut(t) /\ UNCHANGED <<steps, okCount, run>>
     ELSE
     /\ steps' = [steps EXCEPT ![thr[t].sid].st = "completed"]
     /\ okCount' = [okCount EXCEPT ![n] = @ + 1]
     /\ SetT(t, [thr[t] EXCEPT !.pc = "wPick", !.done = @ \cup {n}, !.ex = @ \cup {n},
                  !.edges = @ \cup Edges({n}), !.nxt = @ \cup Succ(n)])
     /\ UNCHANGED run
  /\ UNCHANGED <<active, execLive, hbLeft, crashes>>

\* X4 engine.ts:1044-1084 + checkpoint.ts:60-116 — failed with retries left:
\* one step write (failed, retryCount+1, nextRetryAt). executeStep
\* returns outcome "completed" with no successors, so walkGraph adds the
\* node to its in-memory completed set (engine.ts:548).
\* F8: fenced. Retries exhausted (reachable only through a re-claimed row):
\* step failed and run failed (while running/waiting) in one transaction;
\* executeStep throws, so the walk sees outcome "failed".
XFail(t) ==
  /\ thr[t].pc = "xFail"
  /\ LET n == thr[t].cur
         i == thr[t].sid IN
     IF FixStepFence /\ ~Fence(t)
     THEN StaleOut(t) /\ UNCHANGED <<steps, run>>
     ELSE IF FixStepFence /\ thr[t].rc >= MaxRetries
     THEN /\ steps' = [steps EXCEPT ![i].st = "failed", ![i].nra = FALSE]
          /\ run' = "failed"
          /\ StaleOut(t)
     ELSE
     /\ steps' = [steps EXCEPT ![i].st = "failed", ![i].rc = IF FixStepFence THEN thr[t].rc + 1 ELSE 1,
                               ![i].nra = TRUE, ![i].task = NextTask(i)]
     /\ SetT(t, [thr[t] EXCEPT !.pc = "wPick",
                  !.done = IF FixPendingRetryGate THEN @ ELSE @ \cup {n},
                  !.edges = IF FixPendingRetryGate THEN @ \cup Edges({n}) ELSE @,
                  !.ex = @ \cup {n}])
     /\ UNCHANGED run
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* XR (#4352, #4353) engine.ts:1269-1290 — the executor failed with
\* retryable = FALSE (BaseExecutor.run refuses a node of a run that an
\* extension started; an inline script node of a run that acts as an
\* extension). No retry policy whatever the attempt: the exhausted XFail
\* branch, step and run failed in one fenced transaction, on a first attempt
\* too. executeStep throws, so the walk sees outcome "failed".
XRefuse(t) ==
  /\ thr[t].pc = "xRefuse"
  /\ LET i == thr[t].sid IN
     IF ~Fence(t)
     THEN UNCHANGED <<steps, run>>
     ELSE /\ steps' = [steps EXCEPT ![i].st = "failed", ![i].nra = FALSE]
          /\ run' = "failed"
  /\ StaleOut(t)
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* XH (#4352) engine.ts:1341-1348 — the executor succeeded and its mustPass
\* validation halts: no retry policy, or since #4352 a validator that failed
\* with retryable = FALSE (validation.ts:132-145; before, that took the policy
\* and went to XFail). Fenced checkpointStepFailure with markRunFailed: false:
\* the step fails for good and the run is left as it is, so the walk sees
\* "failed" in a live run, re-checks the joins and settles in WFinal.
\* JoinHalts gives the join node the same verdict. #4404: so does TaskChecks a
\* re-claimed agent-task row whose bound task completed (XChild), and since
\* #4724 a re-claimed approval or wait row whose request resolved.
XHalt(t) ==
  /\ thr[t].pc = "xCkOk"
  /\ \/ thr[t].cur \in Branches /\ "halt" \in BranchOutcomes \cup TaskChecks
     \/ thr[t].cur = "M" /\ JoinHalts
  /\ steps' = IF Fence(t) THEN [steps EXCEPT ![thr[t].sid].st = "failed", ![thr[t].sid].nra = FALSE]
              ELSE steps
  /\ StaleOut(t)
  /\ UNCHANGED <<run, active, execLive, okCount, hbLeft, crashes>>

\* XV (#4404) engine.ts:1323-1373 — the other two verdicts on a re-claimed
\* agent-task row whose bound task completed while no process owned the row.
\* The checks run on this path since before #4404. "error" (validateOutputSchema
\* or a thrown validator): the XRefuse write, step and run failed with no
\* retry. "retry": the validation's policy as in XFail, but the completed task
\* stays bound to the row, so the poller's next attempt reads the same output
\* again (TaskRead). Exhausted: step and run failed; executeStep returns
\* outcome "completed" (no throw), so the walk's `fl` stays as it is.
\* A re-claimed sub-workflow row whose child completed takes the same checks;
\* its next attempt starts a new child (NextTask). Since #4724 (F18) so does a
\* re-claimed approval or wait row whose request resolved; it stays bound.
XCheckFails(t) ==
  /\ thr[t].pc = "xCkOk"
  /\ thr[t].cur \in Branches
  /\ LET i == thr[t].sid IN
     \/ /\ "error" \in TaskChecks
        /\ IF Fence(t)
           THEN steps' = [steps EXCEPT ![i].st = "failed", ![i].nra = FALSE] /\ run' = "failed"
           ELSE UNCHANGED <<steps, run>>
        /\ StaleOut(t)
     \/ /\ "retry" \in TaskChecks
        /\ IF ~Fence(t)
           THEN StaleOut(t) /\ UNCHANGED <<steps, run>>
           ELSE /\ SetT(t, [thr[t] EXCEPT !.pc = "wPick", !.ex = @ \cup {thr[t].cur}])
                /\ IF thr[t].rc < MaxRetries
                   THEN /\ steps' = [steps EXCEPT ![i].st = "failed", ![i].rc = thr[t].rc + 1, ![i].nra = TRUE,
                                                  ![i].task = NextTask(i)]
                        /\ UNCHANGED run
                   ELSE /\ steps' = [steps EXCEPT ![i].st = "failed", ![i].nra = FALSE]
                        /\ run' = "failed"
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* XT (#3851) engine.ts:1029-1045 — CheckpointThrows: the checkpoint write
\* (checkpointStep at xCkOk, checkpointStepWaiting at xCkWait) throws and its
\* transaction rolls back, so the throw writes nothing. executeStep's catch
\* then settles the claimed row with a fenced checkpointStepFailure and no
\* retry policy (maxRetries 0): the exhausted XFail branch, step and run
\* failed in one transaction. Stale: nothing is written. Either way executeStep
\* rethrows and walkGraph's catch (engine.ts:627) reports "failed". Before
\* #3851 (F14 off) the catch wrote nothing: the row stayed `running` with no
\* owner, and recovery re-walked it every sweep (F13 re-claims an agent-task
\* row; any other node gets a new row). The throw has no effect of its own,
\* so it is fused with the catch.
XCkThrow(t) ==
  /\ CheckpointThrows
  /\ thr[t].pc \in {"xCkOk", "xCkWait"}
  /\ LET i == thr[t].sid IN
     IF ~FixThrowSettles \/ ~Fence(t)
     THEN StaleOut(t) /\ UNCHANGED <<steps, run>>
     ELSE /\ steps' = [steps EXCEPT ![i].st = "failed", ![i].nra = FALSE]
          /\ run' = "failed"
          /\ StaleOut(t)
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* X5 engine.ts:729-732 + checkpoint.ts:82-104 — checkpointStepWaiting CAS.
\* CR (#2030) engine.ts:952-957: a parked sub-workflow step calls
\* resumeFromChildRun inline, because a child that finished before the park
\* had its event dropped (E1 saw the step still running). Modelled as a
\* re-delivery: the row's event thread re-enters E1. The walker blocks on the
\* real call and then reports "waiting", so letting it run on concurrently
\* only adds interleavings.
XCkWait(t) ==
  /\ thr[t].pc = "xCkWait"
  /\ LET i == thr[t].sid
         n == thr[t].cur
         e == Ev(i, steps[i].tg) IN
     IF steps[i].st = "running" /\ run \in {"running", "waiting"}
     THEN /\ steps' = [steps EXCEPT ![i].st = "waiting"]
          /\ run' = "waiting"
          /\ thr' = [thr EXCEPT ![t] = [thr[t] EXCEPT !.pc = "wPick", !.hasW = TRUE],
                                ![e] = IF ChildRunResume /\ steps[i].task \in {"ok", "fail"}
                                          /\ thr[e].pc = "eDone"
                                       THEN [Idle EXCEPT !.pc = "e1", !.sid = i, !.cur = n,
                                                         !.g = steps[i].tg]
                                       ELSE thr[e]]
     ELSE /\ SetT(t, [thr[t] EXCEPT !.pc = "wPick", !.done = @ \cup {n}, !.ex = @ \cup {n}])
          /\ UNCHANGED <<steps, run>>
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* W3 engine.ts:371-392 — end of batch: pause on waiting, else in-walk
\* convergence check over the in-memory completed set.
\* F10 (#2957, #2966) engine.ts:631: a waiting outcome pauses only its own
\* branch; the walk keeps routing (Awaited holds any join the parked step
\* feeds) and ends in its finalizer instead of returning.
WBatchEnd(t) ==
  /\ thr[t].pc = "wPick"
  /\ thr[t].pend = {}
  /\ IF (thr[t].hasW /\ ~FixParkSiblings) \/ (thr[t].fl /\ run = "failed")
     THEN \* RF: engine.ts:421-427, a failed outcome re-reads the run and stops when it is failed
          SetT(t, [thr[t] EXCEPT !.pc = "wRet"])
     ELSE LET w == thr[t]
              \* F6: the gate re-reads the steps; a predecessor whose latest
              \* step completed in another walk joins the completed set.
              wd == IF FixJoinWaitsLive THEN w.done \cup LatestIn({"completed"}) ELSE w.done
              \* F12 (#3019) engine.ts:677-680: a branch this walk failed with
              \* a retry pending is in completedNodeIds, but the gate does not
              \* count it while its latest row is still pending the retry.
              gd == IF FixJoinRetryPending THEN wd \ LatestRetry ELSE wd
              \* F16 (#4167) engine.ts:644-669: readyBatch over the routed
              \* successors, plus the deferred joins after a failed outcome
              \* (recheckJoins), gated on the step rows only.
              rn == IF FixJoinTrace
                    THEN {n \in w.nxt \cup (IF w.fl THEN Deferred ELSE {}) : n \notin w.ex /\ JoinReady(n)}
                    ELSE {n \in w.nxt : n \notin w.ex
                           /\ {p \in Preds(n) : <<p, n>> \in w.edges \/ Awaited(p, w.edges)}
                                \subseteq gd}
          IN IF rn # {}
             THEN SetT(t, [thr[t] EXCEPT !.pend = rn, !.nxt = {}, !.done = wd, !.fl = FALSE])
             ELSE SetT(t, [thr[t] EXCEPT !.pc = "wFinal", !.done = wd, !.dh = FALSE])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* W4 engine.ts:403-453 — finalization transaction (guarded on running).
\* F6: a node whose latest step is running belongs to another walker, which
\* finalizes the run when it settles. F11 engine.ts:698: so does a run another
\* walk still holds (this walk released its own hold first, engine.ts:688).
WFinal(t) ==
  /\ thr[t].pc = "wFinal"
  /\ IF run = "running" /\ ~(FixJoinWaitsLive /\ LatestIn({"running"}) # {})
       /\ ~(FixSuccessorDebt /\ Owed)
     THEN LET hasW == \E i \in StepIds : steps[i].st = "waiting"
                        \/ (FixPendingRetryGate /\ steps[i].st \in {"running", "pending"})
              hasPR == \E i \in StepIds : PendingRetry(i)
          IN run' = IF hasW THEN "waiting"
                    ELSE IF hasPR THEN "running"
                    ELSE SettledOutcome
     ELSE UNCHANGED run
  /\ SetT(t, [thr[t] EXCEPT !.pc = "wRet"])
  /\ UNCHANGED <<steps, active, execLive, okCount, hbLeft, crashes>>

\* W5 engine.ts:229-233 — leave the walk (activeWalks decrement). F11: the
\* `finally` also drops a successor-routing hold still held (early stop).
WRet(t) ==
  /\ thr[t].pc = "wRet"
  /\ active' = active - 1
  /\ SetT(t, [thr[t] EXCEPT !.pc = thr[t].ret, !.dh = FALSE])
  /\ UNCHANGED <<run, steps, execLive, okCount, hbLeft, crashes>>

----------------------------------------------------------------------------
(* Unreadable replay state (#1926). Run and step reads open the sealed     *)
(* `*_replay` copy lazily; when it cannot be opened the reader throws      *)
(* WorkflowReplayStateError and failRunOnUnreadableReplay fails the run    *)
(* (and the claimed step) instead of replaying redacted values. Each read  *)
(* site below is an alternative to the action that performs the read.      *)

\* RF1 engine.ts:298 <- :330 rehydrateCompletedStepOutputs opens each
\* completed step's output. Reached only when a completed row exists.
WStartUnreadable(t) ==
  /\ ReplayUnreadable
  /\ thr[t].pc = "wStart"
  /\ NodesWith("completed") # {}
  /\ SetT(t, [thr[t] EXCEPT !.pc = "rfRun", !.rf = "wRet"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* RF2 engine.ts:408 <- :747 (F3) a memoized completed node opens its stored
\* output after the dedup transaction; executeStep's .catch fails the run and
\* reports outcome "failed".
XDedupUnreadable(t) ==
  /\ ReplayUnreadable
  /\ thr[t].pc = "xDedup"
  /\ run \in {"running", "waiting"}
  /\ FixConcurrentJoin
  /\ thr[t].cur \in NodesWith("completed")
  /\ SetT(t, [thr[t] EXCEPT !.pc = "rfRun", !.rf = "wPick", !.fl = TRUE,
               !.ex = @ \cup {thr[t].cur}])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* RFS engine.ts:243-250 failRunOnUnreadableReplay, step write:
\* updateWorkflowRunStep(stepId, failed, nextRetryAt null). `WHERE id = ?`
\* only (db.ts updateWorkflowRunStep): no status guard.
RFStep(t) ==
  /\ thr[t].pc \in {"pRF", "eRF", "hRF"}
  /\ steps' = [steps EXCEPT ![thr[t].sid].st = "failed", ![thr[t].sid].nra = FALSE]
  /\ SetT(t, [thr[t] EXCEPT !.pc = "rfRun"])
  /\ UNCHANGED <<run, active, execLive, okCount, hbLeft, crashes>>

\* RFR engine.ts:252 failRunOnUnreadableReplay, run write (a separate await):
\* updateWorkflowRun(runId, failed). `WHERE id = ?` only: no status guard.
RFRun(t) ==
  /\ thr[t].pc = "rfRun"
  /\ run' = "failed"
  /\ SetT(t, [thr[t] EXCEPT !.pc = thr[t].rf])
  /\ UNCHANGED <<steps, active, execLive, okCount, hbLeft, crashes>>

Walk(t) == WStart(t) \/ WPick(t) \/ XDedup(t) \/ XRun(t) \/ XChild(t) \/ XTaskIns(t) \/ XCkOk(t) \/ XFail(t) \/ XRefuse(t) \/ XHalt(t) \/ XCheckFails(t)
           \/ XCkWait(t) \/ XCkThrow(t) \/ WBatchEnd(t) \/ WFinal(t) \/ WRet(t)
           \/ WStartUnreadable(t) \/ XDedupUnreadable(t) \/ RFStep(t) \/ RFRun(t)

----------------------------------------------------------------------------
(* Initial trigger: startWorkflowExecution -> walkGraph([T])               *)
\* engine.ts:136-186: createWorkflowRun commits `running`; with workflow.input
\* set, resolveRenderedWorkflowInputs awaits before walkGraph registers the walk.
IStart ==
  /\ thr[TInit].pc = "iStart"
  /\ run' = "running"
  /\ IF InputAwait
     THEN SetT(TInit, [thr[TInit] EXCEPT !.pc = "iWalk"]) /\ UNCHANGED active
     ELSE Call(TInit, {"T"}, "iDone")
  /\ UNCHANGED <<steps, execLive, okCount, hbLeft, crashes>>

IWalk ==
  /\ thr[TInit].pc = "iWalk"
  /\ Call(TInit, {"T"}, "iDone")
  /\ UNCHANGED <<run, steps, execLive, okCount, hbLeft, crashes>>

----------------------------------------------------------------------------
(* Retry poller (retry-poller.ts)                                          *)

\* P1 retry-poller.ts:35 / db.ts getRetryableSteps — snapshot, no run filter.
P1 ==
  /\ thr[TPoll].pc = "pIdle"
  /\ \E i \in StepIds : PendingRetry(i)
  /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p2", !.R = {i \in StepIds : PendingRetry(i)}])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* P2 retry-poller.ts:37-39 — next row; getWorkflowRun.
P2 ==
  /\ thr[TPoll].pc = "p2"
  /\ IF thr[TPoll].R = {}
     THEN SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "pIdle"])
     ELSE \E i \in thr[TPoll].R :
            SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p3", !.R = @ \ {i}, !.sid = i,
                          !.cur = steps[i].node, !.rc = steps[i].rc, !.rs = run])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* P3 retry-poller.ts:54-59 — failed run set back to running (blind).
\* F1: skip the row unless the run is live and the row is still retry-pending.
P3 ==
  /\ thr[TPoll].pc = "p3"
  /\ IF FixPollerRunGuard
     THEN SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p4"]) /\ UNCHANGED run
     ELSE /\ run' = IF thr[TPoll].rs = "failed" THEN "running" ELSE run
          /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p4"])
  /\ UNCHANGED <<steps, active, execLive, okCount, hbLeft, crashes>>

\* P4 retry-poller.ts:62-66 — step -> running, nextRetryAt cleared (blind).
\* F1: one transaction, conditional on the row still being retry-pending
\* and the run being running/waiting/failed-by-this-step.
\* F15 (#4169): a failed run is no longer revived. claimRetry drops the
\* queued retry (dropStepRetry) unless the run has no error and no finishedAt
\* and this row is its only failed row; every modelled run failure writes
\* both, so a failed run always drops the retry.
P4 ==
  /\ thr[TPoll].pc = "p4"
  /\ LET i == thr[TPoll].sid IN
     IF FixPollerRunGuard /\ FixRetryDisarm /\ run = "failed" /\ PendingRetry(i)
     THEN /\ steps' = [steps EXCEPT ![i].nra = FALSE]
          /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p2"])
          /\ UNCHANGED <<execLive, run, active>>
     ELSE IF FixPollerRunGuard /\ ~(PendingRetry(i) /\ run \in {"running", "waiting", "failed"})
     THEN /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p2"])
          /\ UNCHANGED <<steps, execLive, run, active>>
     ELSE /\ steps' = [steps EXCEPT ![i].st = "running", ![i].nra = FALSE]
          /\ execLive' = [execLive EXCEPT ![thr[TPoll].cur] = @ + 1]
          /\ run' = IF FixPollerRunGuard /\ run = "failed" THEN "running" ELSE run
          /\ active' = IF FixRecoveryRetry THEN active + 1 ELSE active
          /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p5"])
  /\ UNCHANGED <<okCount, hbLeft, crashes>>

\* P5 retry-poller.ts:113-117 — executor.run.
P5 ==
  /\ thr[TPoll].pc = "p5"
  /\ execLive' = [execLive EXCEPT ![thr[TPoll].cur] = @ - 1]
  /\ \E o \in Outcomes(thr[TPoll].cur) :
       CASE o = "ok" -> SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p6"]) /\ UNCHANGED steps
         [] o = "fail" -> SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p7"]) /\ UNCHANGED steps
         [] o = "refuse" -> SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p7n"]) /\ UNCHANGED steps
         [] o = "async" ->
              IF FixStepFence /\ ChildRunResume
              THEN ChildStart(TPoll, "p6", "p7", "p8")
              ELSE IF AgentTaskBranches
              THEN \* F13: the executor first reads the task bound to the step
                   \* (agent-task.ts:72); a walk may have re-claimed this row.
                   TaskRead(TPoll, "p6", "p5i", "p8")
              ELSE /\ steps' = [steps EXCEPT ![thr[TPoll].sid].task = "run", ![thr[TPoll].sid].tg = @ + 1]
                   /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p8"])
  /\ UNCHANGED <<run, active, okCount, hbLeft, crashes>>

\* F13: the poller's task insert after a "none" read (TaskIns). Refused: the
\* executor throws and the fenced P7 writes nothing for a row no longer running.
P5i ==
  /\ thr[TPoll].pc = "p5i"
  /\ TaskIns(TPoll, "p7", "p8")
  /\ UNCHANGED <<run, active, execLive, okCount, hbLeft, crashes>>

\* P5U retry-poller.ts:66 `run.context` opens the sealed context after the
\* claim; the catch (:204 / :210) fails the claimed step and the run.
P5Unreadable ==
  /\ ReplayUnreadable
  /\ thr[TPoll].pc = "p5"
  /\ execLive' = [execLive EXCEPT ![thr[TPoll].cur] = @ - 1]
  /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "pRF", !.rf = "pRel"])
  /\ UNCHANGED <<run, steps, active, okCount, hbLeft, crashes>>

\* P6 retry-poller.ts:217-224 — checkpointStep, then walkGraph(successors).
\* F8: fenced on the claim (fence = the snapshot's retryCount, :66); stale
\* skips the row.
\* F16 (#4167) retry-poller.ts:282-303: the fenced checkpoint, the successor
\* lookup, the successor-routing hold and, when it routes successors, run ->
\* running share one transaction (claimAndOweWalk), so a run a sibling parked
\* is live again for the walk's finalizer.
P6 ==
  /\ thr[TPoll].pc = "p6"
  /\ LET n == thr[TPoll].cur IN
     IF FixStepFence /\ ~Fence(TPoll)
     THEN SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "pRel"]) /\ UNCHANGED <<steps, okCount, active, run>>
     ELSE
     /\ steps' = [steps EXCEPT ![thr[TPoll].sid].st = "completed"]
     /\ okCount' = [okCount EXCEPT ![n] = @ + 1]
     /\ run' = IF FixJoinTrace /\ Succ(n) # {} THEN "running" ELSE run
     /\ IF Succ(n) # {}
        THEN Call(TPoll, Succ(n), "pRel")
        ELSE SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p9"]) /\ UNCHANGED active
  /\ UNCHANGED <<execLive, hbLeft, crashes>>

\* P9 retry-poller.ts:202 / :323 — no successors: run -> completed (blind).
\* F1: finalize through the guarded finalizeOrWait-shaped transaction.
\* F11 retry-poller.ts:437: not while some walk holds the run.
\* #4236 (retry-poller.ts:421-445): the settled run takes SettledOutcome, like
\* WFinal, instead of a blind completed (all branches failed -> failed).
P9 ==
  /\ thr[TPoll].pc = "p9"
  /\ run' = IF FixPollerRunGuard
            THEN IF run \notin {"running", "waiting"} THEN run
                 ELSE IF (\E i \in StepIds : steps[i].st = "waiting" \/ steps[i].st = "running"
                                             \/ PendingRetry(i))
                         \/ (FixSuccessorDebt /\ Owed)
                      THEN run ELSE SettledOutcome
            ELSE "completed"
  /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "pRel"])
  /\ UNCHANGED <<steps, active, execLive, okCount, hbLeft, crashes>>

\* P7 retry-poller.ts:124-130 + checkpoint.ts:43-65 — re-failed.
\* F8: fenced; exhausted writes the step and the run in one transaction
\* (checkpoint.ts:97-115), so P10 is not a separate step.
P7 ==
  /\ thr[TPoll].pc = "p7"
  /\ LET i == thr[TPoll].sid IN
     IF FixStepFence /\ ~Fence(TPoll)
     THEN SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "pRel"]) /\ UNCHANGED <<steps, run>>
     ELSE IF thr[TPoll].rc < MaxRetries
     THEN /\ steps' = [steps EXCEPT ![i].st = "failed", ![i].rc = thr[TPoll].rc + 1,
                                    ![i].nra = TRUE, ![i].task = NextTask(i)]
          /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "pRel"])
          /\ UNCHANGED run
     ELSE IF FixStepFence
     THEN /\ steps' = [steps EXCEPT ![i].st = "failed", ![i].nra = FALSE]
          /\ run' = "failed"
          /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "pRel"])
     ELSE /\ steps' = [steps EXCEPT ![i].st = "failed", ![i].nra = FALSE]
          /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p10"])
          /\ UNCHANGED run
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* P7n (#4352, #4353): the no-retry settles of a retried attempt, whatever its
\* retryCount: a result with retryable = FALSE (retry-poller.ts:161-175, from
\* P5) or a halted validation of an "ok" result (:246-256, from P6's pc). Both
\* fail the step and the run in one fenced transaction: unlike XHalt, the
\* poller's halt does not pass markRunFailed: false.
\* TaskChecks: "error" (retry-poller.ts:222-233) and "halt" on a bound
\* completed task (P5's TaskRead) settle the same way.
P7NoRetry ==
  /\ \/ thr[TPoll].pc = "p7n"
     \/ /\ "halt" \in BranchOutcomes \/ {"error", "halt"} \cap TaskChecks # {}
        /\ thr[TPoll].pc = "p6" /\ thr[TPoll].cur \in Branches
  /\ IF Fence(TPoll)
     THEN /\ steps' = [steps EXCEPT ![thr[TPoll].sid].st = "failed", ![thr[TPoll].sid].nra = FALSE]
          /\ run' = "failed"
     ELSE UNCHANGED <<steps, run>>
  /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "pRel"])
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* P6V retry-poller.ts:258-276: the validation of a bound completed task asks
\* for a retry. The fenced policy write is P7's; the task stays bound.
P6Retry ==
  /\ "retry" \in TaskChecks
  /\ thr[TPoll].pc = "p6" /\ thr[TPoll].cur \in Branches
  /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p7"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* P10 checkpoint.ts:67-74 — retries exhausted: run -> failed (separate write).
P10 ==
  /\ thr[TPoll].pc = "p10"
  /\ run' = IF FixPollerRunGuard /\ run \notin {"running", "waiting"} THEN run ELSE "failed"
  /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "pRel"])
  /\ UNCHANGED <<steps, active, execLive, okCount, hbLeft, crashes>>

\* P8 retry-poller.ts:159 — checkpointStepWaiting CAS.
\* F8 + CR retry-poller.ts:161-166: a parked sub-workflow step calls
\* resumeFromChildRun inline, as XCkWait does (re-delivery to E1).
P8 ==
  /\ thr[TPoll].pc = "p8"
  /\ LET i == thr[TPoll].sid
         e == Ev(i, steps[i].tg) IN
     IF steps[i].st = "running" /\ run \in {"running", "waiting"}
     THEN /\ steps' = [steps EXCEPT ![i].st = "waiting"] /\ run' = "waiting"
          /\ thr' = [thr EXCEPT ![TPoll] = [thr[TPoll] EXCEPT !.pc = "pRel"],
                                ![e] = IF FixStepFence /\ ChildRunResume
                                          /\ steps[i].task \in {"ok", "fail"} /\ thr[e].pc = "eDone"
                                       THEN [Idle EXCEPT !.pc = "e1", !.sid = i, !.cur = thr[TPoll].cur,
                                                         !.g = steps[i].tg]
                                       ELSE thr[e]]
     ELSE /\ UNCHANGED <<steps, run>>
          /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "pRel"])
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* End of one poller row. F4 retry-poller.ts:57, :218: the poller holds
\* activeWalks (holdWorkflowRun) for the row it executes, so recovery's
\* existing isWorkflowRunActive guard covers it.
PRel ==
  /\ thr[TPoll].pc = "pRel"
  /\ active' = IF FixRecoveryRetry THEN active - 1 ELSE active
  /\ SetT(TPoll, [thr[TPoll] EXCEPT !.pc = "p2"])
  /\ UNCHANGED <<run, steps, execLive, okCount, hbLeft, crashes>>

Poller == P1 \/ P2 \/ P3 \/ P4 \/ P5 \/ P5i \/ P5Unreadable \/ P6 \/ P6Retry \/ P7 \/ P7NoRetry \/ P8 \/ P9 \/ P10 \/ PRel \/ Walk(TPoll)

----------------------------------------------------------------------------
(* Heartbeat recoverIncompleteRuns (recovery.ts)                          *)

\* #4404, #4691 task-step-routing.ts validateAndSettle: the claim of a finished
\* async step whose node declares `outputSchema` or `validation`
\* (TaskChecks # {}) takes two actions, because the validator is awaited (it may
\* call a model). Both the live event (E2, ES) and the sweeps (H8, HS) call it.
\* #4404 covered agent tasks; #4691 adds successful child runs, approvals and
\* waits (checkpointPortStepAndResolveSuccessors), which settled unchecked.
\* CV: the process-local `validatingSteps` set admits one caller per task, or
\* since #4691 per step attempt when no task owns the step, then
\* checkStepResult reads the run, step, task and lineage outside any
\* transaction. Either one failing drops the caller. #4691 also requires the
\* caller's retryCount; Bound(i, g) implies it, because a row is `waiting` with
\* one task generation (or child) in one attempt only.
\* The set entry lives while its owner is at `eV` / `hV`; a crash clears it.
\* The set test and the reads are fused: an owner whose reads then fail only
\* turns a second caller away from a claim that owner just found not open.
Validating(i, g) == \E u \in Threads : /\ thr[u].pc \in {"eV", "hV"}
                                       /\ thr[u].sid = i /\ thr[u].g = g
CheckOpen(i, g) == /\ steps[i].st = "waiting" /\ Bound(i, g) /\ steps[i].task = "ok"
                   /\ run \in {"running", "waiting"} /\ TreeLive
CheckStart(t, vPc, back) ==
  /\ SetT(t, [thr[t] EXCEPT !.pc = IF CheckOpen(thr[t].sid, thr[t].g)
                                      /\ ~Validating(thr[t].sid, thr[t].g) THEN vPc ELSE back])
  /\ UNCHANGED <<run, steps, active, okCount>>

\* CS task-step-routing.ts settleStep: one claimAndOweWalk transaction re-reads
\* everything CV read (for a child run also that it is still the attempt's
\* child), then writes the verdict. With TaskChecks = {} (ES, HS) the only
\* verdict is "pass": the unchecked claim of a completed child.
\* error: checkpointStepFailure with no policy, step and run failed.
\* retry: the validation's policy; queued like a failed task (RetryRow, the
\*   task is detached so the poller dispatches a fresh one; a new attempt of a
\*   sub-workflow step has no child yet), or exhausted: step and run failed,
\*   the task stays bound. PortBranches: nothing is detached, so the poller's
\*   attempt finds the same resolved request or wait by step id
\*   (human-in-the-loop.ts, wait.ts) and checks the same output (P6Retry).
\* halt: the step fails for good, the run is set `running` and the caller
\*   walks the deferred joins, also when there are none (validationHalted).
\* pass: the claim as before #4404.
\* claimAndOweWalk takes its hold only for a non-empty successor list, so a
\* claim that walks nothing has a gap before walkGraph takes its own (walkPc).
\* `fin`: what the caller does after a pass with no successors.
CheckSettle(t, back, fin, walkPc) ==
  LET i == thr[t].sid
      n == thr[t].cur
      failRun == /\ steps' = [steps EXCEPT ![i].st = "failed", ![i].nra = FALSE]
                 /\ run' = "failed"
                 /\ SetT(t, [thr[t] EXCEPT !.pc = back])
                 /\ UNCHANGED <<okCount, active>>
  IN
  IF ~CheckOpen(i, thr[t].g)
  THEN SetT(t, [thr[t] EXCEPT !.pc = back]) /\ UNCHANGED <<steps, okCount, run, active>>
  ELSE \E v \in IF TaskChecks = {} THEN {"pass"} ELSE TaskChecks :
         CASE v = "error" -> failRun
           [] v = "retry" ->
                IF steps[i].rc < MaxRetries
                THEN /\ steps' = [steps EXCEPT ![i] = IF PortBranches
                                                       THEN [RetryRow(i) EXCEPT !.task = steps[i].task]
                                                       ELSE RetryRow(i)]
                     /\ SetT(t, [thr[t] EXCEPT !.pc = back])
                     /\ UNCHANGED <<okCount, run, active>>
                ELSE failRun
           [] v = "halt" ->
                /\ steps' = [steps EXCEPT ![i].st = "failed", ![i].nra = FALSE]
                /\ run' = "running"
                /\ UNCHANGED okCount
                /\ IF Deferred # {} THEN Call(t, Deferred, back)
                   ELSE SetT(t, [thr[t] EXCEPT !.pc = walkPc]) /\ UNCHANGED active
           [] v = "pass" ->
                /\ steps' = [steps EXCEPT ![i].st = "completed"]
                /\ okCount' = [okCount EXCEPT ![n] = @ + 1]
                /\ run' = "running"
                /\ IF Succ(n) # {} THEN Call(t, Succ(n), back)
                   ELSE SetT(t, [thr[t] EXCEPT !.pc = fin]) /\ UNCHANGED active

\* resume.ts finalizeOrWait (EFin, H13): transaction. Pre-F9 no run-status
\* guard (CX13). F9 (#2377): a run that is not running/waiting, or whose tree
\* is cancelled, is left as it is.
FinalizeOrWait ==
  IF FixCancelTree /\ run \notin {"running", "waiting"}
  THEN run
  ELSE IF (FixJoinWaitsLive /\ LatestIn({"running"}) # {}) \/ (FixSuccessorDebt /\ Owed)
  THEN \* F6: leave it to the live walk, whose finalizer needs `running`.
       \* F11 resume.ts:326: also while some walk holds the run.
       IF run = "waiting" THEN "running" ELSE run
  ELSE IF \E j \in StepIds : steps[j].st = "waiting"
       \/ (FixTaskRetry /\ PendingRetry(j))
       \/ (FixPendingRetryGate /\ steps[j].st \in {"running", "pending"})
  THEN "waiting" ELSE "completed"

Ready(done, edges) ==
  {n \in Nodes : /\ n \notin done
                 /\ \/ Preds(n) = {}
                    \/ LET ap == {p \in Preds(n) : <<p, n>> \in edges}
                       IN ap # {} /\ ap \subseteq done}

\* Each node's latest step row (steps are appended in insert order).
LatestIds == {i \in StepIds : ~\E j \in StepIds : j > i /\ steps[j].node = steps[i].node}

\* H1 recovery.ts:63-68 — running run ids; activeWalks check.
H1 ==
  /\ thr[THb].pc = "hIdle"
  /\ hbLeft > 0
  /\ hbLeft' = hbLeft - 1
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = IF run = "running" /\ ~(GuardActiveWalk /\ active > 0)
                                      THEN "h2" ELSE "h5"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, crashes>>

\* H2 recovery.ts:69-85 — re-read run, completed steps, routing; findReadyNodes.
\* F4 recovery.ts:88-93: a node pending retry belongs to the retry poller.
H2 ==
  /\ thr[THb].pc = "h2"
  /\ IF run # "running"
     THEN SetT(THb, [thr[THb] EXCEPT !.pc = "h5"])
     ELSE LET done == NodesWith("completed")
          IN SetT(THb, [thr[THb] EXCEPT !.pc = "h3", !.done = done,
                         !.pend = {n \in Ready(done, Edges(done)) :
                                     FixRecoveryRetry => n \notin RetryNodes}])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* H2U recovery.ts:86 `run.context` throws after the status check; the catch
\* (:121) fails the run, and the sweep moves on to the waiting runs.
H2Unreadable ==
  /\ ReplayUnreadable
  /\ thr[THb].pc = "h2"
  /\ run = "running"
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = "rfRun", !.rf = "h5"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* H3 recovery.ts:87-106 — activeWalks re-check; complete or re-walk.
H3 ==
  /\ thr[THb].pc = "h3"
  /\ IF GuardActiveWalk /\ active > 0
     THEN SetT(THb, [thr[THb] EXCEPT !.pc = "h5"]) /\ UNCHANGED active
     ELSE IF thr[THb].pend = {} /\ FixRecoveryRetry /\ RetryNodes # {}
          THEN SetT(THb, [thr[THb] EXCEPT !.pc = "h5"]) /\ UNCHANGED active
     ELSE IF thr[THb].pend = {}
          THEN SetT(THb, [thr[THb] EXCEPT !.pc = "h4"]) /\ UNCHANGED active
          ELSE Call(THb, thr[THb].pend, "h5")
  /\ UNCHANGED <<run, steps, execLive, okCount, hbLeft, crashes>>

\* H4 recovery.ts:88-94 — run -> completed (blind write, no transaction).
\* F4 recovery.ts:159-179 completeIfSettled: one transaction, only while the
\* run is still running, no row is pending retry, and no node's latest row is
\* live. F11 recovery.ts:238: and no walk holds the run.
H4 ==
  /\ thr[THb].pc = "h4"
  /\ run' = IF FixRecoveryRetry
            THEN IF /\ run = "running"
                    /\ ~\E i \in StepIds : PendingRetry(i)
                    /\ ~(FixSuccessorDebt /\ Owed)
                    /\ ~\E i \in LatestIds : steps[i].st \in {"waiting", "running", "pending"}
                 THEN "completed" ELSE run
            ELSE "completed"
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = "h5"])
  /\ UNCHANGED <<steps, active, execLive, okCount, hbLeft, crashes>>

\* H5 recovery.ts:186 getStuckWorkflowRuns — waiting steps whose task is terminal.
\* Snapshot rows <<step, task generation, task status>>.
H5 ==
  /\ thr[THb].pc = "h5"
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = "h6",
                 \* CR: a sub-workflow step has no agent task, so the join finds no row.
                 !.R = IF run = "waiting" /\ ~ChildRunResume
                       THEN {<<i, steps[i].tg, steps[i].task>> :
                               i \in {j \in StepIds : steps[j].st = "waiting" /\ steps[j].task \in {"ok", "fail", "nr"}}}
                       ELSE {}])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* H6 recovery.ts:189-193 — next stuck row; getWorkflowRun must be waiting.
H6 ==
  /\ thr[THb].pc = "h6"
  /\ IF thr[THb].R = {}
     THEN SetT(THb, [thr[THb] EXCEPT !.pc = IF ChildRunResume THEN "h9" ELSE "hIdle"])
     ELSE \E r \in thr[THb].R :
            SetT(THb, [thr[THb] EXCEPT !.R = @ \ {r}, !.sid = r[1], !.g = r[2], !.cur = steps[r[1]].node,
                        \* PortBranches: the approval and wait sweeps have no such
                        \* check of their own; H8C re-reads the run.
                        !.pc = IF run # "waiting" /\ ~PortBranches THEN "h6"
                               ELSE IF r[3] = "fail" THEN (IF FixTaskRetry THEN "h7r" ELSE "h7")
                               ELSE IF r[3] = "nr" THEN "h7"
                               ELSE "h8"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* H7R F7 recovery.ts:196-213 -> task-step-routing.ts:146-174 scheduleTaskStepRetry:
\* one transaction; claim the step while waiting AND bound to the snapshot's
\* task; retries left -> queue for the poller; exhausted -> fall through to H7.
H7R ==
  /\ thr[THb].pc = "h7r"
  /\ LET i == thr[THb].sid IN
     IF steps[i].st = "waiting" /\ Bound(i, thr[THb].g) /\ TreeLive
     THEN IF steps[i].rc < MaxRetries
          THEN /\ steps' = [steps EXCEPT ![i] = RetryRow(i)]
               /\ SetT(THb, [thr[THb] EXCEPT !.pc = "h6"])
          ELSE SetT(THb, [thr[THb] EXCEPT !.pc = "h7"]) /\ UNCHANGED steps
     ELSE SetT(THb, [thr[THb] EXCEPT !.pc = "h6"]) /\ UNCHANGED steps
  /\ UNCHANGED <<run, active, execLive, okCount, hbLeft, crashes>>

\* H7 recovery.ts:221-227 -> task-step-routing.ts:47-70 failStepAndRunIfWaiting.
\* F7: fenced on the snapshot's task still being bound (ownerTaskId).
H7 ==
  /\ thr[THb].pc = "h7"
  /\ LET i == thr[THb].sid IN
     IF steps[i].st = "waiting" /\ (FixTaskRetry => Bound(i, thr[THb].g))
     THEN steps' = [steps EXCEPT ![i].st = "failed"] /\ run' = "failed"
     ELSE UNCHANGED <<steps, run>>
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = "h6"])
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* H8 recovery.ts:243-251 — claim (completeTaskStepAndResolveSuccessors),
\* then always walkGraph(successors), even when empty. F7: ownerTaskId fence.
\* The walk is fused with the claim; for an empty list that hides the gap
\* described at CS, which H8V / HWalk model.
\* #4404: a node with checks takes H8C / H8V instead.
H8 ==
  /\ thr[THb].pc = "h8"
  /\ TaskChecks = {}
  /\ LET i == thr[THb].sid
         n == thr[THb].cur IN
     IF steps[i].st = "waiting" /\ (FixTaskRetry => Bound(i, thr[THb].g)) /\ TreeLive
     THEN /\ steps' = [steps EXCEPT ![i].st = "completed"]
          /\ okCount' = [okCount EXCEPT ![n] = @ + 1]
          /\ run' = "running"
          /\ Call(THb, Succ(n), "h6")
     ELSE /\ SetT(THb, [thr[THb] EXCEPT !.pc = "h6"])
          /\ UNCHANGED <<steps, okCount, run, active>>
  /\ UNCHANGED <<execLive, hbLeft, crashes>>

\* H8C / H8V (#4404) recovery.ts:327-361: the checked claim (CV, CS). A failed
\* or retried step ends the row; a pass or a halt always walks. #4691: the
\* child (HS), approval and wait sweeps settle through continueAfterResume, as
\* E2V does: a pass with no successors runs finalizeOrWait (H13), a halt walks.
H8C ==
  /\ thr[THb].pc = "h8" /\ TaskChecks # {}
  /\ CheckStart(THb, "hV", "h6")
  /\ UNCHANGED <<execLive, hbLeft, crashes>>
HBack == IF ChildRunResume THEN "h10" ELSE "h6"
H8V ==
  /\ thr[THb].pc = "hV"
  /\ CheckSettle(THb, HBack, IF ChildRunResume \/ PortBranches THEN "h13" ELSE "hW", "hW")
  /\ UNCHANGED <<execLive, hbLeft, crashes>>
HWalk ==
  /\ thr[THb].pc = "hW"
  /\ Call(THb, {}, HBack)
  /\ UNCHANGED <<run, steps, execLive, okCount, hbLeft, crashes>>

\* H8U recovery.ts:232 `run.context` throws before the claim; the catch
\* (:272) fails the run (no step id).
H8Unreadable ==
  /\ ReplayUnreadable
  /\ thr[THb].pc = "h8"
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = "rfRun", !.rf = "h6"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* F8 + CR resume.ts resumeFromChildRun, first transaction: re-reads the step
\* and the child of its CURRENT attempt (the row's `task`; an older attempt's
\* child never settles it). Still running: no claim. #4691: nor when the step
\* moved to another attempt since the caller read it (retryCount; one child per
\* attempt, so Bound on the child the caller saw). A failed child with retries
\* left schedules a retry (RetryRow, as ER/H7R); exhausted fails the step and
\* the run (failStepAndRunIfWaiting).
\* #4691: a completed child writes nothing here. Its output leaves the
\* transaction, and `next` (ES, HS) settles it in a second one, after the
\* node's checks. Before, this transaction also claimed the completed child,
\* which is ChildClaim and its settle with nothing in between.
ChildClaim(t, back, next) ==
  LET i == thr[t].sid
      tk == steps[i].task IN
  IF steps[i].st # "waiting" \/ ~Bound(i, thr[t].g) \/ tk \notin {"ok", "fail"} \/ ~TreeLive
  THEN SetT(t, [thr[t] EXCEPT !.pc = back]) /\ UNCHANGED <<steps, run>>
  ELSE IF tk = "ok"
  THEN SetT(t, [thr[t] EXCEPT !.pc = next]) /\ UNCHANGED <<steps, run>>
  ELSE IF steps[i].rc < MaxRetries
  THEN /\ steps' = [steps EXCEPT ![i] = RetryRow(i)]
       /\ SetT(t, [thr[t] EXCEPT !.pc = back])
       /\ UNCHANGED run
  ELSE /\ steps' = [steps EXCEPT ![i].st = "failed"] /\ run' = "failed"
       /\ SetT(t, [thr[t] EXCEPT !.pc = back])

\* --- Case 5 (#2030): waiting sub-workflow steps whose child run is terminal ---
\* H9 recovery.ts:65-72 -> workflow-runs.ts getSettledChildRunParentSteps:
\* waiting sub-workflow rows whose child is terminal. No run-status filter.
H9 ==
  /\ thr[THb].pc = "h9"
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = "h10",
                 !.R = {<<i, steps[i].tg, steps[i].task>> :
                          i \in {j \in StepIds : steps[j].st = "waiting" /\ steps[j].task \in {"ok", "fail"}}}])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* H10 resume.ts:974-988 resumeFromChildRun pre-checks, outside any
\* transaction: step still waiting, child outcome (null while it runs), run
\* waiting or running. Pre-F8: no task-generation fence and no retry policy;
\* F8: the claim transaction (HC) settles on the current attempt's child, and
\* since #4691 only while that is still the attempt read here (g).
H10 ==
  /\ thr[THb].pc = "h10"
  /\ IF thr[THb].R = {}
     THEN SetT(THb, [thr[THb] EXCEPT !.pc = IF FixStepFence THEN "h14" ELSE "hIdle"])
     ELSE \E r \in thr[THb].R :
            LET i == r[1] IN
            SetT(THb, [thr[THb] EXCEPT !.R = @ \ {r}, !.sid = i, !.cur = steps[i].node,
                        !.g = IF FixStepFence THEN steps[i].tg ELSE r[2],
                        !.pc = IF run \notin {"waiting", "running"} \/ steps[i].st # "waiting"
                                  \/ (~FixStepFence /\ steps[i].task \notin {"ok", "fail"}) THEN "h10"
                               ELSE IF FixStepFence THEN "hC"
                               ELSE IF steps[i].task = "ok" THEN "h11" ELSE "h12"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* HC F8: the claim transaction (ChildClaim), then back to H10 or on to HS.
HC ==
  /\ thr[THb].pc = "hC"
  /\ ChildClaim(THb, "h10", "hS")
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* HS (#4691) settle of a completed child, in its own transaction: unchecked
\* (CS with the verdict "pass"), or through the checks (CV, then H8V).
HS ==
  /\ thr[THb].pc = "hS"
  /\ IF TaskChecks = {} THEN CheckSettle(THb, "h10", "h13", "hW") ELSE CheckStart(THb, "hV", "h10")
  /\ UNCHANGED <<execLive, hbLeft, crashes>>

\* --- Case 7 (F8, #2364): sub-workflow rows a crash left running ---
\* H14 recovery.ts:186 -> workflow-runs.ts:55-69 getRunningSubWorkflowSteps:
\* each node's latest row, `running`, in a running or waiting run.
H14 ==
  /\ thr[THb].pc = "h14"
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = "h15",
                 !.R = IF ChildRunResume /\ run \in {"running", "waiting"}
                       THEN {i \in LatestIds : steps[i].node \in Branches /\ steps[i].st = "running"}
                       ELSE {}])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* H15 recovery.ts:185: skip a row whose run is walked or whose step an
\* executeStep call owns (isWorkflowRunActive, isStepExecuting).
H15 ==
  /\ thr[THb].pc = "h15"
  /\ IF thr[THb].R = {}
     THEN SetT(THb, [thr[THb] EXCEPT !.pc = "hIdle"])
     ELSE \E i \in thr[THb].R :
            SetT(THb, [thr[THb] EXCEPT !.R = @ \ {i}, !.sid = i, !.cur = steps[i].node,
                        !.pc = IF (GuardActiveWalk /\ active > 0) \/ i \in Owned THEN "h15" ELSE "h16"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* H16 recovery.ts:187-188: re-read the run; only running or waiting.
H16 ==
  /\ thr[THb].pc = "h16"
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = IF run \in {"running", "waiting"} THEN "h17" ELSE "h15"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* H17 recovery.ts:192-202: isWorkflowRunActive re-check, then
\* walkGraph([node]); executeStep re-claims the row (XDedup).
H17 ==
  /\ thr[THb].pc = "h17"
  /\ IF GuardActiveWalk /\ active > 0
     THEN SetT(THb, [thr[THb] EXCEPT !.pc = "h15"]) /\ UNCHANGED active
     ELSE Call(THb, {thr[THb].cur}, "h15")
  /\ UNCHANGED <<run, steps, execLive, okCount, hbLeft, crashes>>

\* H17U recovery.ts:195 `run.context` throws before the walk; the catch
\* (:205) fails the run (no step id).
H17Unreadable ==
  /\ ReplayUnreadable
  /\ thr[THb].pc = "h17"
  /\ ~(GuardActiveWalk /\ active > 0)
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = "rfRun", !.rf = "h15"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* H11 (pre-F8) resume.ts checkpointPortStepAndResolveSuccessors
\* (task-step-routing.ts: CAS on step waiting AND, since #2257, run
\* waiting or running; then run -> running), then walkGraph(successors) or
\* finalizeOrWait.
H11 ==
  /\ thr[THb].pc = "h11"
  /\ LET i == thr[THb].sid
         n == thr[THb].cur IN
     IF steps[i].st = "waiting" /\ run \in {"waiting", "running"}
     THEN /\ steps' = [steps EXCEPT ![i].st = "completed"]
          /\ okCount' = [okCount EXCEPT ![n] = @ + 1]
          /\ run' = "running"
          /\ IF Succ(n) # {}
             THEN Call(THb, Succ(n), "h10")
             ELSE SetT(THb, [thr[THb] EXCEPT !.pc = "h13"]) /\ UNCHANGED active
     ELSE /\ SetT(THb, [thr[THb] EXCEPT !.pc = "h10"])
          /\ UNCHANGED <<steps, okCount, run, active>>
  /\ UNCHANGED <<execLive, hbLeft, crashes>>

\* H11U resume.ts:992 `run.context` throws before the claim;
\* failClosedOnUnreadableReplay fails the step, then the run. Since #2314 the
\* read precedes the failed-child branch too (h12).
H11Unreadable ==
  /\ ReplayUnreadable
  /\ thr[THb].pc \in {"h11", "h12", "hC"}
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = "hRF", !.rf = "h10"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* H12 resume.ts:997-1004 failStepAndRunIfWaiting (no ownerTaskId).
H12 ==
  /\ thr[THb].pc = "h12"
  /\ LET i == thr[THb].sid IN
     IF steps[i].st = "waiting"
     THEN steps' = [steps EXCEPT ![i].st = "failed"] /\ run' = "failed"
     ELSE UNCHANGED <<steps, run>>
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = "h10"])
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* H13 resume.ts continueAfterResume -> finalizeOrWait (as EFin): run-status
\* guard only with F9.
H13 ==
  /\ thr[THb].pc = "h13"
  /\ run' = FinalizeOrWait
  /\ SetT(THb, [thr[THb] EXCEPT !.pc = IF PortBranches THEN "h6" ELSE "h10"])
  /\ UNCHANGED <<steps, active, execLive, okCount, hbLeft, crashes>>

Heartbeat == H1 \/ H2 \/ H2Unreadable \/ H8Unreadable \/ H3 \/ H4 \/ H5 \/ H6 \/ H7R \/ H7 \/ H8 \/ H8C \/ H8V \/ HWalk
             \/ H9 \/ H10 \/ H11 \/ H11Unreadable \/ H12 \/ H13 \/ HC \/ HS
             \/ H14 \/ H15 \/ H16 \/ H17 \/ H17Unreadable \/ Walk(THb)

----------------------------------------------------------------------------
(* Agent tasks and the task-event handlers (resume.ts)                     *)

\* Task reaches a terminal state; its after-commit bus event is queued.
\* "nr" (TaskEndNoRetry): task.cancelled or, since #2571, task.skipped
\* (skipTask, db/tasks/write.ts). Both call handleTaskFailure with
\* retryable: false (resume.ts:136-145, :149-163), so E1 goes straight to EF.
\* PortBranches: an approval ends approved, rejected or timed out and a wait
\* fired or timed out. Each is a port of a completed step, never a failure.
\* #4726 (resume.ts processBusEvent): one broadcast claims every matching wait
\* before it resumes the first, and resumes the waits of one run in order. Each
\* claim is its own transaction, so it is TaskFinish per row, and the resume is
\* that row's E1. The model lets E1 start at any later point, so both orders,
\* and a crash between the claim and the resume, are already covered.
TaskFinish(i) ==
  /\ i \in StepIds
  /\ steps[i].task = "run"
  /\ \E r \in {"ok"} \cup (IF PortBranches THEN {} ELSE {"fail"})
               \cup (IF TaskEndNoRetry /\ ~ChildRunResume THEN {"nr"} ELSE {}) :
       steps' = [steps EXCEPT ![i].task = r]
  /\ SetT(Ev(i, steps[i].tg), [Idle EXCEPT !.pc = "e1", !.sid = i, !.cur = steps[i].node,
                                            !.g = steps[i].tg])
  /\ UNCHANGED <<run, active, execLive, okCount, hbLeft, crashes>>

\* E1 resume.ts:240-272 / 371-388 — pre-checks outside any transaction.
\* #3955 boundTaskInStatus (resume.ts:484-492): the step's bound task must be
\* the event's task and already hold the event's status, else the event is
\* dropped. A detached row (task = "none") now drops it too; before #3955
\* isStaleTaskEvent dropped it only when another task was bound. TaskFinish
\* sets the bound row's status before queueing its event, so Bound(i, g)
\* is the whole check for every modelled event.
\* CR (#2030): a `workflow.child.finished` event runs resumeFromChildRun
\* (resume.ts:979-985). Pre-F8: no generation fence, the child outcome must
\* be terminal, and a failed child fails the step (no retry policy, EF).
\* F8: the claim transaction EC (ChildClaim) decides on the current attempt,
\* and since #4691 only while that is still the attempt read here (g).
E1(t) ==
  /\ thr[t].pc = "e1"
  /\ LET i == thr[t].sid IN
     SetT(t, [thr[t] EXCEPT !.g = IF ChildRunResume /\ FixStepFence THEN steps[i].tg ELSE @,
                            !.pc =
                IF run \notin {"waiting", "running"} \/ steps[i].st # "waiting"
                   \/ (~ChildRunResume /\ ~Bound(i, thr[t].g))
                   \/ (ChildRunResume /\ ~FixStepFence /\ steps[i].task \notin {"ok", "fail"}) THEN "eDone"
                ELSE IF ChildRunResume /\ FixStepFence THEN "eC"
                ELSE IF steps[i].task = "ok" THEN "e2"
                ELSE IF ChildRunResume THEN "eF"
                ELSE IF FixTaskRetry /\ steps[i].task = "fail" THEN "eR" ELSE "eF"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* E2 resume.ts:231-266 -> task-step-routing.ts:263-314 — claim transaction
\* (re-reads the STEP only), then walkGraph(successors) or finalizeOrWait.
\* CR (pre-F8; with F8 see EC / ES): checkpointPortStepAndResolveSuccessors
\* also re-reads the run inside the claim (#2257): only waiting or running.
\* #4404 resume.ts:276-285: the claim now names the event's task as owner, so
\* it is fenced on the task still being bound, like H8. E1 already checked it
\* and only a claim that leaves `waiting` detaches a task, so this adds no
\* state. A node with checks takes E2C / E2V instead.
E2(t) ==
  /\ thr[t].pc = "e2"
  /\ TaskChecks = {}
  /\ LET i == thr[t].sid
         n == thr[t].cur IN
     IF /\ steps[i].st = "waiting" /\ TreeLive
        /\ IF ChildRunResume THEN run \in {"waiting", "running"} ELSE Bound(i, thr[t].g)
     THEN /\ steps' = [steps EXCEPT ![i].st = "completed"]
          /\ okCount' = [okCount EXCEPT ![n] = @ + 1]
          /\ run' = "running"
          /\ IF Succ(n) # {}
             THEN Call(t, Succ(n), "eDone")
             ELSE SetT(t, [thr[t] EXCEPT !.pc = "eFin"]) /\ UNCHANGED active
     ELSE /\ SetT(t, [thr[t] EXCEPT !.pc = "eDone"])
          /\ UNCHANGED <<steps, okCount, run, active>>
  /\ UNCHANGED <<execLive, hbLeft, crashes>>

\* E2C / E2V (#4404) resume.ts:276-313: the checked claim (CV, CS). A failed or
\* retried step stops here (:288); a pass walks its successors or runs
\* finalizeOrWait, and a halt always walks (:296), so the walk finalizer
\* classifies the run instead of finalizeOrWait's blind `completed`. #4691:
\* ES enters E2V too, and an approval or wait step (PortBranches) takes both.
E2C(t) ==
  /\ thr[t].pc = "e2" /\ TaskChecks # {}
  /\ CheckStart(t, "eV", "eDone")
  /\ UNCHANGED <<execLive, hbLeft, crashes>>
E2V(t) ==
  /\ thr[t].pc = "eV"
  /\ CheckSettle(t, "eDone", "eFin", "eW")
  /\ UNCHANGED <<execLive, hbLeft, crashes>>
EWalk(t) ==
  /\ thr[t].pc = "eW"
  /\ Call(t, {}, "eDone")
  /\ UNCHANGED <<run, steps, execLive, okCount, hbLeft, crashes>>

\* E2U resume.ts:231 `run.context` throws after the E1 checks, before the
\* claim; failClosedOnUnreadableReplay (resume.ts:165-175) fails the event's
\* step and the run. CR: since #2314 resumeFromChildRun reads `run.context`
\* (resume.ts:992) before BOTH branches, so a failed child (eF) can throw too.
E2Unreadable(t) ==
  /\ ReplayUnreadable
  /\ \/ thr[t].pc = "e2"
     \/ ChildRunResume /\ thr[t].pc \in {"eF", "eC"}
  /\ SetT(t, [thr[t] EXCEPT !.pc = "eRF", !.rf = "eDone"])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* E3 resume.ts:291-322 finalizeOrWait — transaction; run-status guard only with F9 (CX13).
\* F7: a retry-pending row keeps the run waiting, like a waiting row.
EFin(t) ==
  /\ thr[t].pc = "eFin"
  /\ run' = FinalizeOrWait
  /\ SetT(t, [thr[t] EXCEPT !.pc = "eDone"])
  /\ UNCHANGED <<steps, active, execLive, okCount, hbLeft, crashes>>

\* ER F7 resume.ts:344-359 -> scheduleTaskStepRetry (task.failed only): the
\* same claim transaction as H7R. not-claimed stops; not-eligible -> EF.
ER(t) ==
  /\ thr[t].pc = "eR"
  /\ LET i == thr[t].sid IN
     IF steps[i].st = "waiting" /\ Bound(i, thr[t].g) /\ TreeLive
     THEN IF steps[i].rc < MaxRetries
          THEN /\ steps' = [steps EXCEPT ![i] = RetryRow(i)]
               /\ SetT(t, [thr[t] EXCEPT !.pc = "eDone"])
          ELSE SetT(t, [thr[t] EXCEPT !.pc = "eF"]) /\ UNCHANGED steps
     ELSE SetT(t, [thr[t] EXCEPT !.pc = "eDone"]) /\ UNCHANGED steps
  /\ UNCHANGED <<run, active, execLive, okCount, hbLeft, crashes>>

\* E4 resume.ts:366 markRunFailed -> failStepAndRunIfWaiting (onNodeFailure "fail").
EF(t) ==
  /\ thr[t].pc = "eF"
  /\ LET i == thr[t].sid IN
     IF steps[i].st = "waiting"
     THEN steps' = [steps EXCEPT ![i].st = "failed"] /\ run' = "failed"
     ELSE UNCHANGED <<steps, run>>
  /\ SetT(t, [thr[t] EXCEPT !.pc = "eDone"])
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* EC F8 + CR: the resumeFromChildRun claim transaction (ChildClaim).
EC(t) ==
  /\ thr[t].pc = "eC"
  /\ ChildClaim(t, "eDone", "eS")
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* ES (#4691) settle of a completed child, as HS: unchecked, or CV then E2V.
ES(t) ==
  /\ thr[t].pc = "eS"
  /\ IF TaskChecks = {} THEN CheckSettle(t, "eDone", "eFin", "eW") ELSE CheckStart(t, "eV", "eDone")
  /\ UNCHANGED <<execLive, hbLeft, crashes>>

Event(t) == E1(t) \/ E2(t) \/ E2C(t) \/ E2V(t) \/ EWalk(t) \/ E2Unreadable(t) \/ EFin(t) \/ ER(t) \/ EF(t) \/ EC(t) \/ ES(t) \/ Walk(t)

----------------------------------------------------------------------------
(* User actions (resume.ts)                                                *)

\* C1 resume.ts cancelWorkflowRun -> cancelWorkflowRunRows — one transaction.
\* Pre-F9: steps already `failed` count as terminal and are skipped,
\* nextRetryAt included. F9 (#2377): every open task of the run is cancelled
\* (also one left on a terminal row), queued retries are dropped
\* (disarmWorkflowTreeRetries), and an already cancelled run is swept again.
Cancel ==
  /\ thr[TCancel].pc = "cIdle"
  /\ run # "none"
  /\ IF run \notin RunTerminal \/ (FixCancelTree /\ run = "cancelled")
     THEN /\ steps' = [i \in StepIds |->
                        IF steps[i].st \in StepTerminal
                        THEN IF FixCancelTree
                             THEN [steps[i] EXCEPT !.nra = IF steps[i].st = "failed" THEN FALSE ELSE @,
                                                   !.task = IF @ = "run" THEN "cancelled" ELSE @]
                             ELSE steps[i]
                        ELSE [steps[i] EXCEPT !.st = "cancelled",
                                              !.task = IF @ = "run" THEN "cancelled" ELSE @]]
          /\ run' = "cancelled"
     ELSE UNCHANGED <<steps, run>>
  /\ SetT(TCancel, [thr[TCancel] EXCEPT !.pc = "cDone"])
  /\ UNCHANGED <<active, execLive, okCount, hbLeft, crashes>>

\* U1 resume.ts:471-512 retryFailedRun — reads outside the transaction.
\* Since #2316 the failed step is the first node (in order of its first row)
\* whose LATEST row is failed (latestStepPerNode, resume.ts:480-483); an older
\* failed row of a node that has a newer row is history and is not picked.
IsLatestRow(i) == \A j \in StepIds : steps[j].node = steps[i].node => j <= i
FirstRow(n) == CHOOSE i \in StepIds : steps[i].node = n
                 /\ \A j \in StepIds : steps[j].node = n => i <= j
LatestFailed(i) == steps[i].st = "failed" /\ IsLatestRow(i)
U1 ==
  /\ thr[TRetry].pc = "uIdle"
  /\ run = "failed"
  /\ \E i \in StepIds : LatestFailed(i)
  /\ LET fs == CHOOSE i \in StepIds : LatestFailed(i)
                        /\ \A j \in StepIds : LatestFailed(j)
                              => FirstRow(steps[i].node) <= FirstRow(steps[j].node)
         done == NodesWith("completed")
     IN SetT(TRetry, [thr[TRetry] EXCEPT !.pc = "u2", !.sid = fs, !.cur = steps[fs].node,
                       !.pend = {n \in Ready(done, Edges(done)) :
                                   FixUserRetryLive => n \notin NodesWith("running") \cup NodesWith("waiting")}
                                \cup {steps[fs].node}])
  /\ UNCHANGED <<run, steps, active, execLive, okCount, hbLeft, crashes>>

\* U2 resume.ts:518-546 — claim transaction, then walkGraph (:567).
\* F15 (#4169): the transaction first disarms every queued retry of the run
\* (disarmWorkflowTreeRetries), then resets to `pending` the latest row of
\* every node it will walk whose row is failed, not only the failed step.
\* Pre-F15 only the failed step was reset and queued retries stayed armed (CX9).
U2 ==
  /\ thr[TRetry].pc = "u2"
  /\ IF run = "failed"
     THEN /\ steps' = IF FixRetryDisarm
                      THEN [j \in StepIds |->
                              IF steps[j].st = "failed" /\ IsLatestRow(j)
                                 /\ steps[j].node \in thr[TRetry].pend
                              THEN [steps[j] EXCEPT !.st = "pending", !.nra = FALSE]
                              ELSE IF steps[j].st = "failed"
                              THEN [steps[j] EXCEPT !.nra = FALSE]
                              ELSE steps[j]]
                      ELSE [steps EXCEPT ![thr[TRetry].sid].st = "pending"]
          /\ run' = "running"
          /\ Call(TRetry, thr[TRetry].pend, "uDone")
     ELSE /\ SetT(TRetry, [thr[TRetry] EXCEPT !.pc = "uDone"])
          /\ UNCHANGED <<steps, run, active>>
  /\ UNCHANGED <<execLive, okCount, hbLeft, crashes>>

User == Cancel \/ U1 \/ U2 \/ Walk(TRetry)

----------------------------------------------------------------------------
(* Process crash: in-memory state is lost (activeWalks, executor calls,    *)
(* undelivered bus events). Boot runs recovery once and restarts the poller.*)
Crash ==
  /\ crashes > 0
  /\ crashes' = crashes - 1
  /\ thr' = [t \in Threads |->
               IF t = TPoll THEN [Idle EXCEPT !.pc = "pIdle"]
               ELSE IF t = THb THEN [Idle EXCEPT !.pc = "hIdle"]
               ELSE IF t = TCancel THEN [Idle EXCEPT !.pc = IF thr[t].pc = "cIdle" THEN "cIdle" ELSE "cDone"]
               ELSE IF t = TRetry THEN [Idle EXCEPT !.pc = IF thr[t].pc = "uIdle" THEN "uIdle" ELSE "uDone"]
               ELSE [Idle EXCEPT !.pc = "dead"]]
  /\ active' = 0
  /\ execLive' = [n \in Nodes |-> 0]
  /\ hbLeft' = hbLeft + 1
  /\ UNCHANGED <<run, steps, okCount>>

Next ==
  \/ IStart \/ IWalk \/ Walk(TInit)
  \/ Poller
  \/ Heartbeat
  \/ \E i \in 1..MaxSteps : TaskFinish(i)
  \/ \E t \in EvThreads : Event(t)
  \/ User
  \/ Crash

Spec == Init /\ [][Next]_vars

StateBound == Len(steps) <= MaxSteps

----------------------------------------------------------------------------
(* Invariants (design doc section 5)                                       *)

\* Inv1: a terminal run never gains a running/pending step, and completed /
\* cancelled runs never change status.
TerminalRunStaysQuiet ==
  [][ /\ (run \in {"completed", "cancelled"} => run' = run)
      /\ (run \in RunTerminal /\ run' \in RunTerminal =>
            \A i \in DOMAIN steps' :
              steps'[i].st \in {"running", "pending"} =>
                (i \in StepIds /\ steps[i].st = steps'[i].st)) ]_vars

\* Inv1c (F15, #4169): the retry poller never revives a failed run; only a
\* user retry (U2) does. Checked by Probe-poller-revive*.cfg.
PollerKeepsRunFailed ==
  [][ thr[TPoll].pc = "p4" /\ run = "failed" => run' = "failed" ]_vars

\* Inv1b (RF, #1926): a completed or cancelled run never becomes failed.
\* Narrower than Inv1, so CX13 (cancelled -> completed) does not mask it.
TerminalNeverFails ==
  [][ (run \in {"completed", "cancelled"} => run' # "failed") ]_vars

\* Inv2: at most one live execution per node (non-loop graph: iteration 0).
\* F8 + CR: a sub-workflow executor call only starts or reconnects its
\* attempt's child, unique per (parentStepId, parentStepAttempt) (ChildStart),
\* so for those nodes the child run is the execution and the call is not.
\* F13: likewise an agent-task executor call reuses the task bound to its row,
\* so the task is the execution; a row with a second task ("dup") counts twice.
AtMostOneExecuting ==
  \A n \in Nodes :
    (IF FixStepFence /\ (ChildRunResume \/ FixTaskReclaim) /\ n \in Branches THEN 0 ELSE execLive[n])
      + Cardinality({i \in StepIds : steps[i].node = n /\ steps[i].task = "run"})
      + 2 * Cardinality({i \in StepIds : steps[i].node = n /\ steps[i].task = "dup"}) <= 1

\* Inv3: every node (in particular the convergence node) completes at most once.
ExecutesOnce == \A n \in Nodes : okCount[n] <= 1

\* Inv4: a completed run has no non-terminal step (bf12ab53).
CompletedRunQuiescent ==
  run = "completed" =>
    \A i \in StepIds : steps[i].st \in {"completed", "cancelled"}
                       \/ (steps[i].st = "failed" /\ ~steps[i].nra)

\* Inv3b: the convergence node is only created once every branch completed
\* (every branch is always reached in this graph).
JoinWaitsForAll ==
  [][ Len(steps') > Len(steps) /\ steps'[Len(steps')].node = "M"
        => Branches \subseteq NodesWith("completed") ]_vars

\* Inv3c (CX3): the convergence node is only created once every branch has a
\* step and none is still executing or waiting. Weaker than Inv3b: a branch
\* that failed for good may still join (partial failure), and a branch pending
\* retry is checked by JoinWaitsForRetry (F12).
JoinWaitsForBranches ==
  [][ Len(steps') > Len(steps) /\ steps'[Len(steps')].node = "M"
        => \A b \in Branches : HasRow(b) /\ LatestSt(b) \notin {"running", "waiting", "pending"} ]_vars

\* Inv3e (F12, #3019): the convergence node is not created while a branch's
\* latest row is pending its retry (failed, nextRetryAt set). Checked by
\* Probe-join-retry*.cfg.
JoinWaitsForRetry ==
  [][ Len(steps') > Len(steps) /\ steps'[Len(steps')].node = "M"
        => Branches \cap LatestRetry = {} ]_vars

\* Model sanity (F7): a row dispatches at most 1 + MaxRetries tasks, so every
\* task generation has a handler thread in EvThreads.
TaskGenBound == \A i \in StepIds : steps[i].tg <= MaxRetries + 1

\* Inv3d (F10, F11): a completed run has a row for every node one of whose
\* predecessors' latest row completed: no routed successor was dropped, by a
\* walk that stopped at a park or by a finalizer that completed the run before
\* the walk owing the successor claimed it (XDedup then halts). Checked by
\* Probe-successor-debt*.cfg.
CompletedRunRouted ==
  run = "completed" =>
    \A n \in Nodes : (\E p \in Preds(n) : p \in LatestIn({"completed"})) => HasRow(n)

\* Inv3f (F17, #4406): a completed run finished at least one branch: some node
\* with no next target has a completed latest row. Checked by
\* Probe-branch-end*.cfg, Probe-task-checks*.cfg, Probe-child-checks*.cfg,
\* Probe-port-checks*.cfg and Probe-port-crash*.cfg (not the fan-out one, CX21).
\* Open: CX22 (Probe-check-halt-retry.cfg), where H4 completes a run whose only
\* branch halted.
CompletedRunReachedEnd == run = "completed" => BranchEndDone

\* Inv5 (liveness): the run eventually leaves running/waiting.
EventuallySettles == <>[](run \in RunTerminal)
=============================================================================
