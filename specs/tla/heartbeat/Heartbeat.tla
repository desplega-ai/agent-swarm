---------------------------- MODULE Heartbeat ----------------------------
(***************************************************************************)
(* Server-side heartbeat + the task lifecycle it races with, as the code   *)
(* behaves on main @ 071284ae. Every action maps to file:line and the SQL  *)
(* guard it models in ACTIONS.md. Time is abstracted: `stale[t]` means     *)
(* "lastUpdatedAt older than the stall threshold", and `Age` sets it.     *)
(*                                                                         *)
(* Guard flags let CALIBRATION.md remove historical fixes (G_ flags) and  *)
(* the bug hunt switch on proposed fixes (FIX_ flags).                     *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Workers,          \* worker agents (model values)
    NTasks,           \* task slots; slot 1 is the root, others are children
    MaxVer,           \* bound on progress writes per task
    MaxGen,           \* MAX_RESUME_GENERATIONS (scaled down)
    MaxWorkerCrashes, \* bound on worker SIGKILLs
    MaxApiCrashes,    \* bound on API process crashes
    MaxReopens,       \* bound on in-place reopens of failed tasks (#3951); 0 = no reopen
    G_CLAIM_STATUS,   \* claimTask:  WHERE status = 'unassigned'
    G_TERMINAL_CAS,   \* supersede/fail/complete: WHERE status NOT IN terminal
    G_REBOOT_TOUCHED, \* runRebootSweep: skip tasks claimed after boot
    G_STALL_CAS,      \* supersede/fail also WHERE lastUpdatedAt = observed (#1668)
    G_REBOOT_HB_AGE,  \* runRebootSweep: skip sessions younger than 15 min (#1669)
    G_ORPHAN_REPAIR,  \* sweep re-creates a missing resume (#1670)
    FIX_NO_REBOOT,    \* proposed: delete runRebootSweep, rely on the classifier
    DRAIN_HANDOFF,    \* API drain handoff (#1837), opt-in via API_DRAIN_MAX_MS > 0
    PROVIDER_FALLBACK, \* provider-error fallback supersede (#2736), on when a profile lists fallbacks
    HYPO_REOFFER,     \* hypothetical path that re-offers an unassigned task
    BOOT_TRIAGE_ALWAYS, \* HEARTBEAT_BOOT_TRIAGE_ALWAYS: Lead task on every boot (#1973)
    G_STATUS_FALLBACK,  \* boot triage: a failed gatherSystemStatus still creates the task (#1973)
    TIMER_RACE,         \* boot triage may fire before runRebootSweep finishes (timing assumption off)
    RUNTIME_POOLS,      \* RUNTIME_POOLS_ENABLED (#2045, default off): pool routing, wake release, runtime recovery
    WORKFLOW_STEP,      \* the root task is a workflow agent-task step: a cut fails back to the engine (#2262)
    G_STEP_CUT_FILTER,  \* repair and boot-triage read: AND failureReason IS NOT 'superseded_workflow_task' (#2892)
    G_PROGRESS_STATUS,  \* updateTaskProgress: only a pending or paused row moves to in_progress (#4718)
    FIX_REOPEN_CHILD    \* proposed: reopen refuses a failed task that already has an active child

None == "none"
Tasks == 1..NTasks
Terminal == {"completed", "failed", "cancelled", "superseded", "skipped"}
Active   == {"unassigned", "offered", "pending", "in_progress"}
Status   == Terminal \cup Active \cup {"free"}

VARIABLES
    st,       \* agent_tasks.status ("free" = slot not yet created)
    own,      \* agent_tasks.agentId
    offTo,    \* agent_tasks.offeredTo
    par,      \* agent_tasks.parentTaskId (resume / retry / reroute child)
    gen,      \* resume-generation tag
    pin,      \* crash-recovery-pin / reboot-retry-pin tag
    ver,      \* lastUpdatedAt as a version counter (progress bumps it)
    stale,    \* lastUpdatedAt older than threshold
    sess,     \* active_sessions row: "none" | "live" | "prelive" (last heartbeat
              \* before this API boot, worker still alive) | "dead" (worker gone)
    touched,  \* lastUpdatedAt >= bootEpoch (written since the API booted)
    running,  \* worker-local: tasks the worker process is executing
    alive,    \* worker process up
    cl,       \* worker-local in-flight claim (read done, write pending)
    acc,      \* worker-local in-flight accept (JS offeredTo check done)
    hb,       \* stall classifier program counter
    rb,       \* reboot sweep state
    apiUp,    \* API process up
    wc, ac,   \* crash counters
    liveKill, \* history: a remediation killed a live, progressing task
    badAcc,   \* history: an accept took a task offered to someone else
    cut,      \* workflow-step state of the row: "none" (not a step task) | "step"
              \* (bound to its step) | "cut" (failed, failureReason
              \* superseded_workflow_task) | "queued" (detached, step retry
              \* queued: a cut relabelled superseded, or a completed task whose
              \* result failed the node's validation, #4404) | "retried" (the
              \* retry's task exists) | "absorbed" (relabelled superseded, still
              \* bound, no retry)
    bt,       \* boot-triage gate for the current API boot: armed (90 s timer
              \* pending), hit (runRebootSweep failed a task: the in-memory
              \* rebootAffectedTasks), and history of the gate step: fired,
              \* dirty (a finding or an unreadable status), created (Lead task)
    ro        \* reopens so far (bounded by MaxReopens)

vars == <<st, own, offTo, par, gen, pin, ver, stale, sess, touched, running,
          alive, cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

Free == {s \in Tasks : st[s] = "free"}

\* The owner is alive, executing t, and t has fresh progress.
LiveNow(t) == own[t] # None /\ alive[own[t]] /\ t \in running[own[t]] /\ ~stale[t]

HasActiveChild(t) == \E s \in Tasks : par[s] = t /\ st[s] \in Active

\* Create child slot s of parent p (createTaskExtended). Pinned => pending.
NewChild(s, p, o, g, isPin) ==
    /\ st'  = [st  EXCEPT ![s] = IF o # None THEN "pending" ELSE "unassigned"]
    /\ own' = [own EXCEPT ![s] = o]
    /\ par' = [par EXCEPT ![s] = p]
    /\ gen' = [gen EXCEPT ![s] = g]
    /\ pin' = [pin EXCEPT ![s] = isPin]

\* Rows getSupersededTasksWithoutResume can return, given status 'superseded'
\* and no resume child. An absorbed cut stays bound to its step, so
\* `workflowRunStepId IS NULL` already skips it; a queued or retried cut is
\* detached, and only the failureReason term (#2892) skips it.
RepairSees(t) == cut[t] = "none" \/ (~G_STEP_CUT_FILTER /\ cut[t] \in {"queued", "retried"})

BtOff == [armed |-> FALSE, hit |-> FALSE, fired |-> FALSE, dirty |-> FALSE, created |-> FALSE]

---------------------------------------------------------------------------
Init ==
    /\ st \in {[t \in Tasks |-> IF t = 1 THEN x ELSE "free"] : x \in {"unassigned", "offered"}}
    /\ own = [t \in Tasks |-> None]
    /\ offTo \in {[t \in Tasks |-> IF t = 1 /\ st[1] = "offered" THEN w ELSE None] : w \in Workers}
    /\ par = [t \in Tasks |-> 0]
    /\ gen = [t \in Tasks |-> 0]
    /\ pin = [t \in Tasks |-> FALSE]
    /\ ver = [t \in Tasks |-> 0]
    /\ stale = [t \in Tasks |-> FALSE]
    /\ sess = [t \in Tasks |-> "none"]
    /\ touched = [t \in Tasks |-> FALSE]
    /\ running = [w \in Workers |-> {}]
    /\ alive = [w \in Workers |-> TRUE]
    /\ cl = [w \in Workers |-> 0]
    /\ acc = [w \in Workers |-> 0]
    /\ hb = [pc |-> "idle", t |-> 0, snap |-> 0, act |-> "none"]
    /\ rb = [todo |-> {}, pc |-> "idle", t |-> 0]
    /\ apiUp = TRUE
    /\ wc = 0 /\ ac = 0
    /\ liveKill = FALSE /\ badAcc = FALSE
    /\ bt = BtOff
    /\ cut = [t \in Tasks |-> IF WORKFLOW_STEP /\ t = 1 THEN "step" ELSE "none"]
    /\ ro = 0

---------------------------------------------------------------------------
(* Worker-driven lifecycle (via HTTP: every step needs the API up).       *)

\* poll.ts auto-claim -> claimTask: read the pool ...
ClaimRead(w, t) ==
    /\ apiUp /\ alive[w] /\ cl[w] = 0 /\ running[w] = {}
    /\ st[t] = "unassigned"
    /\ cl' = [cl EXCEPT ![w] = t]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, sess, touched,
                   running, alive, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* ... then UPDATE ... WHERE id = ? AND status = 'unassigned'
ClaimWrite(w) ==
    LET t == cl[w] IN
    /\ apiUp /\ alive[w] /\ t # 0
    /\ cl' = [cl EXCEPT ![w] = 0]
    /\ IF ~G_CLAIM_STATUS \/ st[t] = "unassigned"
         THEN /\ st' = [st EXCEPT ![t] = "in_progress"]
              /\ own' = [own EXCEPT ![t] = w]
              /\ running' = [running EXCEPT ![w] = @ \cup {t}]
              /\ sess' = [sess EXCEPT ![t] = "none"]
              /\ stale' = [stale EXCEPT ![t] = FALSE]
              /\ touched' = [touched EXCEPT ![t] = TRUE]
         ELSE UNCHANGED <<st, own, running, sess, stale, touched>>
    /\ UNCHANGED <<offTo, par, gen, pin, ver, alive, acc, hb, rb, apiUp, wc, ac,
                   liveKill, badAcc, bt, cut, ro>>

\* acceptTask: JS check offeredTo = me ...
AcceptRead(w, t) ==
    /\ apiUp /\ alive[w] /\ acc[w] = 0
    /\ st[t] = "offered" /\ offTo[t] = w
    /\ acc' = [acc EXCEPT ![w] = t]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, sess, touched,
                   running, alive, cl, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* ... then UPDATE SET agentId=?, status='pending' WHERE status IN ('offered','reviewing')
AcceptWrite(w) ==
    LET t == acc[w] IN
    /\ apiUp /\ alive[w] /\ t # 0
    /\ acc' = [acc EXCEPT ![w] = 0]
    /\ IF st[t] = "offered"
         THEN /\ st' = [st EXCEPT ![t] = "pending"]
              /\ own' = [own EXCEPT ![t] = w]
              /\ badAcc' = (badAcc \/ offTo[t] # w)
         ELSE UNCHANGED <<st, own, badAcc>>
    /\ UNCHANGED <<offTo, par, gen, pin, ver, stale, sess, touched, running,
                   alive, cl, hb, rb, apiUp, wc, ac, liveKill, bt, cut, ro>>

\* rejectTask, and releaseStaleOfferedTasksForOfflineAgents (same write). The
\* runner's /finish on an offer still in review is a rejectTask too: `failed`
\* since #3867, `completed` (the session ended with no answer) since #4696.
Reject(t) ==
    /\ apiUp /\ st[t] = "offered"
    /\ st' = [st EXCEPT ![t] = "unassigned"]
    /\ offTo' = [offTo EXCEPT ![t] = None]
    /\ UNCHANGED <<own, par, gen, pin, ver, stale, sess, touched, running, alive,
                   cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* No such path exists in the code; switched on only to show the drift.
ReOffer(t, w) ==
    /\ HYPO_REOFFER /\ apiUp /\ st[t] = "unassigned"
    /\ st' = [st EXCEPT ![t] = "offered"]
    /\ offTo' = [offTo EXCEPT ![t] = w]
    /\ UNCHANGED <<own, par, gen, pin, ver, stale, sess, touched, running, alive,
                   cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* poll.ts: pre-assigned pending -> in_progress (startTask, WHERE status='pending')
PollStart(w, t) ==
    /\ apiUp /\ alive[w] /\ running[w] = {}
    /\ st[t] = "pending" /\ own[t] = w
    /\ st' = [st EXCEPT ![t] = "in_progress"]
    /\ running' = [running EXCEPT ![w] = @ \cup {t}]
    /\ sess' = [sess EXCEPT ![t] = "none"]
    /\ stale' = [stale EXCEPT ![t] = FALSE]
    /\ touched' = [touched EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<own, offTo, par, gen, pin, ver, alive, cl, acc, hb, rb, apiUp,
                   wc, ac, liveKill, badAcc, bt, cut, ro>>

\* runner.ts claimActiveSession: POST /api/active-sessions at the claim, before prep and spawn
RegisterSession(w, t) ==
    /\ apiUp /\ alive[w] /\ t \in running[w] /\ sess[t] = "none"
    /\ st[t] \notin Terminal
    /\ sess' = [sess EXCEPT ![t] = "live"]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, touched, running,
                   alive, cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* claimActiveSession (#3867): the runner registers the session at the claim
\* and starts the task only once the row is confirmed. Refused (4xx: the task
\* or its row is not this runner's) or unconfirmed (no answer, the POST may
\* have landed): the runner drops the task without a terminal write and
\* leaves it to orphan recovery. A landed row nobody beats is `dead`;
\* releaseUnconfirmedSessions deletes it once the API answers, as
\* CleanupSession does. No apiUp guard: an unconfirmed claim is the API being
\* down. Each drop spends the worker crash budget, as a SIGKILL of that one
\* task would.
ClaimUnconfirmed(w, t) ==
    /\ alive[w] /\ t \in running[w] /\ sess[t] = "none" /\ wc < MaxWorkerCrashes
    /\ running' = [running EXCEPT ![w] = @ \ {t}]
    /\ sess' \in {sess, [sess EXCEPT ![t] = "dead"]}
    /\ wc' = wc + 1
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, touched, alive,
                   cl, acc, hb, rb, apiUp, ac, liveKill, badAcc, bt, cut, ro>>

\* PostToolUse hook -> PUT /api/active-sessions/heartbeat (tool activity), or
\* POST /api/session-logs {taskId} -> refreshActiveSessionOnActivity (provider output, #1879)
SessionBeat(w, t) ==
    /\ apiUp /\ alive[w] /\ t \in running[w] /\ sess[t] = "prelive"
    /\ sess' = [sess EXCEPT ![t] = "live"]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, touched, running,
                   alive, cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* updateTaskProgress by the runner of t: bumps lastUpdatedAt with no WHERE on
\* the status. A task that runs is in_progress or terminal, and keeps that.
Progress(w, t) ==
    /\ apiUp /\ alive[w] /\ t \in running[w] /\ ver[t] < MaxVer
    /\ ver' = [ver EXCEPT ![t] = @ + 1]
    /\ stale' = [stale EXCEPT ![t] = FALSE]
    /\ touched' = [touched EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, sess, running, alive, cl, acc,
                   hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* The same write on a task nobody owns: an offer in review (the runner posts
\* each tool call as progress) or a pool task (a post that lands after the
\* offer went back). The route lets any agent write while agentId is NULL. The
\* CASE moves only a pending or paused row to in_progress (#4718), so the row
\* keeps its status, and lastUpdatedAt is read by no modeled guard here: a
\* stuttering step. Before #4718 (G_PROGRESS_STATUS off) every non-terminal row
\* moved to in_progress, with no owner. The pending arm, a session that accepts
\* its offer and works on, is PollStart by the owner.
UnownedProgress(t) ==
    /\ apiUp /\ st[t] \in {"offered", "unassigned"} /\ own[t] = None
    /\ st' = [st EXCEPT ![t] = IF G_PROGRESS_STATUS THEN @ ELSE "in_progress"]
    /\ touched' = [touched EXCEPT ![t] = IF G_PROGRESS_STATUS THEN @ ELSE TRUE]
    /\ UNCHANGED <<own, offTo, par, gen, pin, ver, stale, sess, running, alive, cl, acc,
                   hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* completeTask: WHERE status NOT IN terminal; worker then drops the session.
\* skipTask (#2571, /finish or store-progress with status 'skipped', owner
\* only) is the same terminal CAS with another label, so it is a choice here.
Complete(w, t) ==
    /\ apiUp /\ alive[w] /\ t \in running[w]
    /\ \E out \in {"completed", "skipped"} :
         st' = [st EXCEPT ![t] = IF ~G_TERMINAL_CAS \/ @ \notin Terminal THEN out ELSE @]
    /\ running' = [running EXCEPT ![w] = @ \ {t}]
    /\ sess' = [sess EXCEPT ![t] = "none"]
    /\ UNCHANGED <<own, offTo, par, gen, pin, ver, stale, touched, alive, cl, acc,
                   hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* The runner aborts any task the server holds as terminal (#1820,
\* reconcileActiveTasks, runner.ts:6760): cancelled on every poll via
\* /cancelled-tasks (core.ts:833), failed/superseded on a 30 s status read.
\* The 30 s interval and the 10 s abort grace are abstracted away.
AbortTerminal(w, t) ==
    /\ apiUp /\ alive[w] /\ t \in running[w] /\ st[t] \in Terminal
    /\ running' = [running EXCEPT ![w] = @ \ {t}]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, sess, touched,
                   alive, cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* API drain handoff (#1837): a worker that sees X-Swarm-Draining on /ping or
\* /api/poll calls POST /api/tasks/:id/supersede for its own in-flight task
\* (handOffTasksForApiDrain). The API runs supersedeTask (WHERE status NOT IN
\* terminal, no stall CAS) and then createResumeFollowUp(graceful_shutdown),
\* pinned to the same agent. The two writes are collapsed into one step: a
\* hard crash between them is the HbWrite/HbResume gap, which HbRepair closes.
\* The runner then aborts the session (AbortTerminal frees the slot). Enabled
\* whenever the API is up, not only while draining (over-approximation); the
\* drain's refusal to dispatch only removes behaviors and is not modeled.
\* Since #2736 the same route also runs for a provider error on a task with a
\* claim-time profile (requestProviderFallback, reason provider_fallback):
\* the resume always pins to the caller, ignoring capacity, and runs the same
\* profile on another key or the next fallback profile. Same guards and the same state change, so this action
\* covers it; PROVIDER_FALLBACK enables it without the drain. No fallback left
\* is a no-op on the server (the worker then fails the task: Complete).
\* Since #2970 a provider-fallback resume carries the parent's generation
\* (createResumeFollowUp, reason provider_fallback) and a drain resume takes
\* the next one, so the resume's gen is either, per enabled source.
\* Since #4018 a model-group task whose members on the caller's harness are
\* used up may hop to a member on another harness (crossHarnessMember, only
\* when the worker reports no unsaved git change since the work began on it):
\* that resume is not pinned but created unassigned for the pool, with the
\* parent's generation and no pin tag. Any worker may then claim it here; the
\* harness match that keeps the caller away is abstracted, like affinity.
\* A workflow-step task takes the route's other branch: failTask with reason
\* superseded_workflow_task and no resume (drain only; a provider fallback
\* changes nothing for a step). The engine's actions below take it from there.
\* Resume rows per enabled source: generation g, owner o (None: the pool), pin tag p.
HandoffResumes(t, w) ==
    (IF DRAIN_HANDOFF THEN {[g |-> gen[t] + 1, o |-> w, p |-> TRUE]} ELSE {})
        \cup (IF PROVIDER_FALLBACK
                 THEN {[g |-> gen[t], o |-> w, p |-> TRUE],
                       [g |-> gen[t], o |-> None, p |-> FALSE]}
                 ELSE {})

DrainHandoff(w, t) ==
    /\ (DRAIN_HANDOFF \/ PROVIDER_FALLBACK) /\ apiUp /\ alive[w] /\ t \in running[w]
    /\ st[t] = "in_progress" /\ own[t] = w
    /\ IF cut[t] = "step"
         THEN /\ DRAIN_HANDOFF
              /\ st'  = [st  EXCEPT ![t] = "failed"]
              /\ cut' = [cut EXCEPT ![t] = "cut"]
              /\ UNCHANGED <<own, par, gen, pin>>
         ELSE /\ \E s \in Free, r \in HandoffResumes(t, w) :
                   /\ st'  = [st  EXCEPT ![t] = "superseded",
                                          ![s] = IF r.o # None THEN "pending" ELSE "unassigned"]
                   /\ own' = [own EXCEPT ![s] = r.o]
                   /\ par' = [par EXCEPT ![s] = t]
                   /\ gen' = [gen EXCEPT ![s] = r.g]
                   /\ pin' = [pin EXCEPT ![s] = r.p]
              /\ UNCHANGED cut
    /\ UNCHANGED <<offTo, ver, stale, sess, touched, running, alive, cl, acc, hb, rb,
                   apiUp, wc, ac, liveKill, badAcc, bt, ro>>

WorkerCrash(w) ==
    /\ alive[w] /\ wc < MaxWorkerCrashes
    /\ alive' = [alive EXCEPT ![w] = FALSE]
    /\ sess' = [t \in Tasks |-> IF t \in running[w] /\ sess[t] \in {"live", "prelive"} THEN "dead" ELSE sess[t]]
    /\ running' = [running EXCEPT ![w] = {}]
    /\ cl' = [cl EXCEPT ![w] = 0]
    /\ acc' = [acc EXCEPT ![w] = 0]
    /\ wc' = wc + 1
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, touched, hb, rb,
                   apiUp, ac, liveKill, badAcc, bt, cut, ro>>

WorkerRestart(w) ==
    /\ ~alive[w]
    /\ alive' = [alive EXCEPT ![w] = TRUE]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, sess, touched,
                   running, cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* Time passes without a lastUpdatedAt write.
Age(t) ==
    /\ st[t] = "in_progress" /\ ~stale[t]
    /\ stale' = [stale EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, sess, touched, running,
                   alive, cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

---------------------------------------------------------------------------
(* Heartbeat sweep (API process).                                         *)

\* detectAndRemediateStalledTasks: candidate read + classify + decide.
\* Case C (live session) only records, so it never enters this action.
\* A workflow-step task always takes the fail branch (decideRemediation).
HbRead(t) ==
    /\ apiUp /\ hb.pc = "idle"
    /\ st[t] = "in_progress" /\ stale[t] /\ own[t] # None
    /\ sess[t] \in {"none", "dead"}
    /\ LET resume == cut[t] = "none" /\ ~HasActiveChild(t) /\ gen[t] < MaxGen /\ Free # {}
       IN hb' = [pc |-> "decided", t |-> t, snap |-> ver[t],
                 act |-> IF resume THEN "supersede" ELSE "fail"]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, sess, touched,
                   running, alive, cl, acc, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* supersedeTask / failTask: WHERE id = ? AND status NOT IN terminal
\* AND lastUpdatedAt = <observed> (expectedLastUpdatedAt, #1668). The fail of
\* a workflow-step task carries failureReason superseded_workflow_task (cut).
HbWrite ==
    LET t == hb.t IN
    /\ apiUp /\ hb.pc = "decided"
    /\ IF (~G_TERMINAL_CAS \/ st[t] \notin Terminal) /\ (G_STALL_CAS => ver[t] = hb.snap)
         THEN /\ st' = [st EXCEPT ![t] = IF hb.act = "fail" THEN "failed" ELSE "superseded"]
              /\ liveKill' = (liveKill \/ LiveNow(t))
              /\ sess' = [sess EXCEPT ![t] = IF @ = "dead" THEN "none" ELSE @]
              /\ hb' = [hb EXCEPT !.pc = IF hb.act = "supersede" THEN "resume" ELSE "idle"]
              /\ cut' = [cut EXCEPT ![t] = IF @ = "step" THEN "cut" ELSE @]
         ELSE /\ hb' = [hb EXCEPT !.pc = "idle"]
              /\ UNCHANGED <<st, liveKill, sess, cut>>
    /\ UNCHANGED <<own, offTo, par, gen, pin, ver, stale, touched, running, alive,
                   cl, acc, rb, apiUp, wc, ac, badAcc, bt, ro>>

\* createResumeFollowUp(crash_recovery): pinned to the original agent
\* (a hard crash never marks it offline), separate write, no transaction.
HbResume ==
    LET t == hb.t IN
    /\ apiUp /\ hb.pc = "resume"
    /\ \E s \in Free : NewChild(s, t, own[t], gen[t] + 1, TRUE)
    /\ hb' = [hb EXCEPT !.pc = "idle"]
    /\ UNCHANGED <<offTo, ver, stale, sess, touched, running, alive, cl, acc, rb,
                   apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* repairSupersededWithoutResume (#1670), step 1.5 of the sweep: a superseded
\* parent with no resume child gets one, within the resume budget. The 1 min
\* floor keeps it off an in-flight supersede (hb.pc = "idle"); the 24 h cap is
\* not modeled (the sweep runs well inside it). Since #2892 a workflow-step
\* cut can also be `superseded` with no resume child; the query's failureReason
\* term keeps the repair off it (RepairSees, G_STEP_CUT_FILTER).
HbRepair(t) ==
    /\ G_ORPHAN_REPAIR /\ apiUp /\ hb.pc = "idle"
    /\ st[t] = "superseded" /\ gen[t] < MaxGen /\ RepairSees(t)
    /\ ~\E s \in Tasks : par[s] = t
    /\ \E s \in Free : NewChild(s, t, own[t], gen[t] + 1, TRUE)
    /\ UNCHANGED <<offTo, ver, stale, sess, touched, running, alive, cl, acc, hb, rb,
                   apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* autoAssignPoolTasks -> routePoolTasks (#2045) -> assignUnassignedTaskPending:
\* UPDATE SET agentId=?, status='pending' WHERE status='unassigned' (+ snapshot CAS).
\* With runtime pools on, routing may also pick a sleeping pool agent and wake it.
AutoAssign(t, w) ==
    /\ apiUp /\ (alive[w] \/ RUNTIME_POOLS) /\ running[w] = {} /\ st[t] = "unassigned"
    /\ st' = [st EXCEPT ![t] = "pending"]
    /\ own' = [own EXCEPT ![t] = w]
    /\ UNCHANGED <<offTo, par, gen, pin, ver, stale, sess, touched, running, alive,
                   cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* escalateUnreclaimedResumes: tx { cancel pending pin; Lead reroute ->
\* re-delegated to an explicit agent }. Over budget: fail the pin instead.
Reaper(s) ==
    /\ apiUp /\ st[s] = "pending" /\ pin[s]
    /\ IF gen[s] >= MaxGen \/ Free = {}
         THEN /\ st' = [st EXCEPT ![s] = "failed"]
              /\ UNCHANGED <<own, par, gen, pin>>
         ELSE \E n \in Free, w \in Workers :
                /\ st' = [st EXCEPT ![s] = "cancelled",
                                    ![n] = "pending"]
                /\ own' = [own EXCEPT ![n] = w]
                /\ par' = [par EXCEPT ![n] = s]
                /\ gen' = [gen EXCEPT ![n] = gen[s] + 1]
                /\ pin' = [pin EXCEPT ![n] = FALSE]
    /\ UNCHANGED <<offTo, ver, stale, sess, touched, running, alive, cl, acc, hb, rb,
                   apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* cleanupStaleResources: delete sessions whose heartbeat is > 30 min old.
CleanupSession(t) ==
    /\ apiUp /\ sess[t] = "dead"
    /\ sess' = [sess EXCEPT ![t] = "none"]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, touched, running,
                   alive, cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* reopenTask (#3951): POST /api/tasks/:id/reopen or task-action reopen, by a
\* Lead or the task's creator (not a worker for its own task). One
\* transaction: UPDATE ... WHERE status = 'failed' AND workflowRunId IS NULL
\* AND workflowRunStepId IS NULL, back to `pending` for the kept or named
\* agent, or `unassigned` for the pool. It bumps claimEpoch and lastUpdatedAt
\* and deletes the task's active_sessions row (#3964). It does not look for an
\* active child of the failed row (a reboot-retry child, or a child that made
\* the heartbeat fail instead of supersede); FIX_REOPEN_CHILD adds that check,
\* and has RebootRetry skip a parent that is no longer failed.
\* A worker still running the old attempt is fenced: its progress, finish and
\* store-progress carry the old claimEpoch and get refused once reopenCount >
\* 0, its own session delete is scoped to its runnerSessionId (#3964), and a
\* new attempt on the same runner aborts it (registerActiveTask). So the old
\* attempt leaves `running` here. The new lastUpdatedAt also fails any
\* in-flight HbWrite CAS on t: its observed value can no longer match.
Reopen(t) ==
    /\ apiUp /\ ro < MaxReopens /\ st[t] = "failed" /\ cut[t] = "none"
    /\ FIX_REOPEN_CHILD => ~HasActiveChild(t)
    /\ \E o \in Workers \cup {None} :
         /\ st'  = [st  EXCEPT ![t] = IF o # None THEN "pending" ELSE "unassigned"]
         /\ own' = [own EXCEPT ![t] = o]
    /\ offTo' = [offTo EXCEPT ![t] = None]
    /\ stale' = [stale EXCEPT ![t] = FALSE]
    /\ touched' = [touched EXCEPT ![t] = TRUE]
    /\ sess' = [sess EXCEPT ![t] = "none"]
    /\ running' = [w \in Workers |-> running[w] \ {t}]
    /\ hb' = IF hb.pc = "decided" /\ hb.t = t THEN [hb EXCEPT !.snap = MaxVer + 1] ELSE hb
    /\ ro' = ro + 1
    /\ UNCHANGED <<par, gen, pin, ver, alive, cl, acc, rb, apiUp, wc, ac, liveKill,
                   badAcc, bt, cut>>

---------------------------------------------------------------------------
(* Runtime pools (#2045): API-side writes gated by RUNTIME_POOLS_ENABLED.  *)
(* A pool agent with no runtime is a worker that is not alive; a wake is   *)
(* WorkerRestart, and terminateRuntime is WorkerCrash.                     *)

\* routePoolTasks release: a pending task whose agent's wake expired or that
\* is stranded (no runtime, pool not wakeable) goes back to the pool.
\* releaseTask(wake snapshot): WHERE status='pending' AND agentId=? AND
\* pool_wake_at=?; stranded: WHERE status='pending' AND agentId=? AND
\* pool_wake_at IS NULL. human_pinned tasks are skipped (not modeled).
WakeRelease(t) ==
    /\ RUNTIME_POOLS /\ apiUp /\ st[t] = "pending" /\ own[t] # None /\ ~alive[own[t]]
    /\ st' = [st EXCEPT ![t] = "unassigned"]
    /\ own' = [own EXCEPT ![t] = None]
    /\ UNCHANGED <<offTo, par, gen, pin, ver, stale, sess, touched, running, alive,
                   cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* recordProvisionFailure: after the last provisioning attempt, failTask on the
\* agent's oldest ready pending task (WHERE status NOT IN terminal, in one
\* transaction with the pending read). The owner may be alive: the provision
\* that fails may be one more runtime beside a live one, for work its slots do
\* not cover, for a token rotation or, since #4513, for a new pool image. In the
\* last case no task fails while the agent has a live runtime on the old image
\* (hasOutdated). The image is not a variable, so that skip is not modeled: it
\* only removes behaviors from this action.
ProvisionFail(t) ==
    /\ RUNTIME_POOLS /\ apiUp /\ st[t] = "pending" /\ own[t] # None
    /\ st' = [st EXCEPT ![t] = "failed"]
    /\ UNCHANGED <<own, offTo, par, gen, pin, ver, stale, sess, touched, running, alive,
                   cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

\* recoverRuntime -> recoverSessions -> remediateTaskForDeadRuntime: a runtime
\* declared dead (supervisor, socket-disconnect check) has each in_progress task
\* it held remediated with no staleness gate. Its process no longer runs t.
\* Since #4513 the supervisor also stops a runtime that still boots on an image
\* the pool has left, then recovers what it claimed: WorkerCrash, then this.
\* The lastUpdatedAt CAS reads the row right before the write, so read and
\* write are one step; supersede and resume are collapsed as in DrainHandoff
\* (HbRepair closes a crash between them). The session row is deleted.
\* A workflow-step task takes the fail branch with the cut reason, as in HbWrite.
RuntimeRecover(t) ==
    /\ RUNTIME_POOLS /\ apiUp /\ st[t] = "in_progress" /\ own[t] # None
    /\ t \notin running[own[t]]
    /\ sess' = [sess EXCEPT ![t] = "none"]
    /\ liveKill' = (liveKill \/ LiveNow(t))
    /\ IF cut[t] = "none" /\ ~HasActiveChild(t) /\ gen[t] < MaxGen /\ Free # {}
         THEN /\ \E s \in Free :
                   /\ st'  = [st  EXCEPT ![t] = "superseded", ![s] = "pending"]
                   /\ own' = [own EXCEPT ![s] = own[t]]
                   /\ par' = [par EXCEPT ![s] = t]
                   /\ gen' = [gen EXCEPT ![s] = gen[t] + 1]
                   /\ pin' = [pin EXCEPT ![s] = TRUE]
              /\ UNCHANGED cut
         ELSE /\ st' = [st EXCEPT ![t] = "failed"]
              /\ cut' = [cut EXCEPT ![t] = IF @ = "step" THEN "cut" ELSE @]
              /\ UNCHANGED <<own, par, gen, pin>>
    /\ UNCHANGED <<offTo, ver, stale, touched, running, alive, cl, acc, hb, rb,
                   apiUp, wc, ac, badAcc, bt, ro>>

---------------------------------------------------------------------------
(* Workflow agent-task steps (WORKFLOW_STEP): the engine's side of a      *)
(* supersede cut and of a result the node's validation rejects. A cut     *)
(* whose step ends failed keeps its `failed` row.                         *)

\* scheduleTaskStepRetry (#2262), from task.failed or the workflow recovery
\* sweep. One transaction: detach the cut task from its step, queue the step's
\* retry (nextRetryAt) and, since #2892, relabel the task failed -> superseded
\* (markWorkflowStepTaskSuperseded: WHERE status = 'failed' AND failureReason =
\* 'superseded_workflow_task'). The step's retryCount is carried in `gen`. The
\* relabel bumps lastUpdatedAt on a terminal row, which no modeled guard reads.
StepRetryQueue(t) ==
    /\ WORKFLOW_STEP /\ apiUp /\ st[t] = "failed" /\ cut[t] = "cut" /\ gen[t] < MaxGen
    /\ st'  = [st  EXCEPT ![t] = "superseded"]
    /\ cut' = [cut EXCEPT ![t] = "queued"]
    /\ UNCHANGED <<own, offTo, par, gen, pin, ver, stale, sess, touched, running, alive,
                   cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, ro>>

\* completeTaskStepAndResolveSuccessors on a completed task (#4404): the node's
\* validation asks for a retry. The validator runs outside the transaction;
\* one transaction then re-checks that the step is still `waiting`, on the same
\* attempt (retryCount, #4691), bound to this task and the task still
\* `completed`, detaches the task and queues the step's retry. The attempt is
\* not a variable: its check only removes behaviors. The task row keeps its
\* status. A `skipped` task is never checked. The step's retryCount (bounded by
\* validation.retry.maxRetries) is carried in `gen`, as for a cut. A pass, a
\* halt, an error or spent retries start no new task for the step: no action.
StepCheckRetry(t) ==
    /\ WORKFLOW_STEP /\ apiUp /\ st[t] = "completed" /\ cut[t] = "step" /\ gen[t] < MaxGen
    /\ cut' = [cut EXCEPT ![t] = "queued"]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, sess, touched, running, alive,
                   cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, ro>>

\* Retry poller, about 30 s later: the agent-task executor inserts one fresh
\* task bound to the step, for the node's agent or the pool. It is not a child
\* of the old task (no parentTaskId, not taskType 'resume').
StepRetryTask(t) ==
    /\ WORKFLOW_STEP /\ apiUp /\ cut[t] = "queued"
    /\ \E s \in Free, o \in Workers \cup {None} :
         /\ NewChild(s, 0, o, gen[t] + 1, FALSE)
         /\ cut' = [cut EXCEPT ![t] = "retried", ![s] = "step"]
    /\ UNCHANGED <<offTo, ver, stale, sess, touched, running, alive, cl, acc, hb, rb,
                   apiUp, wc, ac, liveKill, badAcc, bt, ro>>

\* completeTaskStepAndResolveSuccessors with a failureReason (#2932): the
\* workflow absorbs the failure (onNodeFailure "continue", or a
\* collect-outcomes fan-out), the step ends completed, and the same relabel
\* runs in that transaction. No retry; the task stays bound to its step.
StepAbsorb(t) ==
    /\ WORKFLOW_STEP /\ apiUp /\ st[t] = "failed" /\ cut[t] = "cut"
    /\ st'  = [st  EXCEPT ![t] = "superseded"]
    /\ cut' = [cut EXCEPT ![t] = "absorbed"]
    /\ UNCHANGED <<own, offTo, par, gen, pin, ver, stale, sess, touched, running, alive,
                   cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, bt, ro>>

---------------------------------------------------------------------------
(* API crash + boot + runRebootSweep.                                     *)

ApiCrash ==
    /\ apiUp /\ ac < MaxApiCrashes
    /\ apiUp' = FALSE
    /\ hb' = [pc |-> "idle", t |-> 0, snap |-> 0, act |-> "none"]
    /\ rb' = [todo |-> {}, pc |-> "idle", t |-> 0]
    /\ cl' = [w \in Workers |-> 0]
    /\ acc' = [w \in Workers |-> 0]
    /\ ac' = ac + 1
    /\ bt' = [bt EXCEPT !.armed = FALSE, !.hit = FALSE]  \* timer and process memory lost
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, sess, touched,
                   running, alive, wc, liveKill, badAcc, cut, ro>>

\* Boot also arms the boot-triage timer (startHeartbeatChecklist, T+90 s).
ApiBoot ==
    /\ ~apiUp
    /\ apiUp' = TRUE
    /\ touched' = [t \in Tasks |-> FALSE]
    /\ sess' = [t \in Tasks |-> IF sess[t] = "live" THEN "prelive" ELSE sess[t]]
    /\ rb' = [todo |-> IF FIX_NO_REBOOT THEN {} ELSE {t \in Tasks : st[t] = "in_progress"},
              pc |-> "idle", t |-> 0]
    /\ bt' = [BtOff EXCEPT !.armed = TRUE]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, running,
                   alive, cl, acc, hb, wc, ac, liveKill, badAcc, cut, ro>>

\* runRebootSweep: skip if claimed after boot, if the session heartbeated
\* since boot, or (#1669) if its heartbeat is younger than the classifier's
\* 15 min stale-heartbeat threshold; else failTask. Session age is not a
\* variable: `hbOld` picks it per step. Worker lastUpdatedAt writes come with
\* a tool-call heartbeat, so an old heartbeat implies stale lastUpdatedAt
\* (hbOld => stale[t]); a stale task may still have a recent heartbeat.
RebootFail(t) ==
    /\ apiUp /\ rb.pc = "idle" /\ t \in rb.todo
    /\ \E hbOld \in {b \in BOOLEAN : b => stale[t]} :
       IF /\ st[t] = "in_progress" /\ ~(G_REBOOT_TOUCHED /\ touched[t])
          /\ \/ sess[t] = "none"
             \/ sess[t] \in {"prelive", "dead"} /\ (G_REBOOT_HB_AGE => hbOld)
       THEN /\ st' = [st EXCEPT ![t] = "failed"]
            /\ liveKill' = (liveKill \/ LiveNow(t))
            /\ rb' = [rb EXCEPT !.todo = @ \ {t}, !.pc = "retry", !.t = t]
            /\ bt' = [bt EXCEPT !.hit = TRUE]
       ELSE /\ rb' = [rb EXCEPT !.todo = @ \ {t}]
            /\ UNCHANGED <<st, liveKill, bt>>
    /\ UNCHANGED <<own, offTo, par, gen, pin, ver, stale, sess, touched, running,
                   alive, cl, acc, hb, apiUp, wc, ac, badAcc, cut, ro>>

\* Reboot retry child: fresh task, generation tag restarts at 0. Since #3008
\* a workflow-step task (cut = "step") gets no child: the engine retries the
\* step or fails the run from the task.failed event (not modelled). The code
\* does not re-read the parent's status, so a reopen (#3951) between the fail
\* and this insert still gets a sibling; FIX_REOPEN_CHILD adds that re-read.
RebootRetry ==
    /\ apiUp /\ rb.pc = "retry"
    /\ IF Free # {} /\ cut[rb.t] # "step" /\ (FIX_REOPEN_CHILD => st[rb.t] = "failed")
         THEN \E s \in Free : NewChild(s, rb.t, own[rb.t], 0, TRUE)
         ELSE UNCHANGED <<st, own, par, gen, pin>>
    /\ rb' = [rb EXCEPT !.pc = "idle"]
    /\ UNCHANGED <<offTo, ver, stale, sess, touched, running, alive, cl, acc, hb,
                   apiUp, wc, ac, liveKill, badAcc, bt, cut, ro>>

---------------------------------------------------------------------------
(* Boot triage gate (#1973): createBootTriageTask at T+90 s.              *)

\* getBootTriageFindings, read from the state the gate sees. The fourth
\* count, rebootInterrupted, is bt.hit. A superseded task whose resume is the
\* in-flight HbResume is under the 1 min floor, so it does not count; nor does
\* a relabelled workflow-step cut (same query as HbRepair, #2892).
Stalled == \E t \in Tasks : st[t] = "in_progress" /\ stale[t]
SupersededNoResume ==
    \E t \in Tasks : /\ st[t] = "superseded" /\ ~\E s \in Tasks : par[s] = t
                     /\ ~(hb.pc = "resume" /\ hb.t = t) /\ RepairSees(t)
\* Agent status is not a variable: any pending/offered task may have an
\* offline or unregistered holder.
OrphanChoices == IF \E t \in Tasks : st[t] \in {"pending", "offered"}
                   THEN BOOLEAN ELSE {FALSE}

RebootSweepDone == rb.todo = {} /\ rb.pc = "idle"

\* Dedup read, findings read, status read and the task insert collapsed into
\* one step. `readOk` = getBootTriageFindings resolved; `statusOk` =
\* gatherSystemStatus resolved. The 90 s timer is not chained to the 5 s
\* reboot sweep; the model assumes it fires after the sweep (TIMER_RACE off).
BootTriage ==
    /\ apiUp /\ bt.armed
    /\ TIMER_RACE \/ RebootSweepDone
    /\ \E readOk \in BOOLEAN, statusOk \in BOOLEAN, orphan \in OrphanChoices :
         LET findings == bt.hit \/ Stalled \/ orphan \/ SupersededNoResume
             clean    == ~BOOT_TRIAGE_ALWAYS /\ readOk /\ ~findings
         IN bt' = [armed   |-> FALSE,
                   hit     |-> bt.hit,
                   fired   |-> TRUE,
                   dirty   |-> ~readOk \/ findings,
                   created |-> ~clean /\ (G_STATUS_FALLBACK \/ statusOk)]
    /\ UNCHANGED <<st, own, offTo, par, gen, pin, ver, stale, sess, touched, running,
                   alive, cl, acc, hb, rb, apiUp, wc, ac, liveKill, badAcc, cut, ro>>

---------------------------------------------------------------------------
Next ==
    \/ \E w \in Workers, t \in Tasks :
         ClaimRead(w, t) \/ AcceptRead(w, t) \/ PollStart(w, t) \/ RegisterSession(w, t)
         \/ ClaimUnconfirmed(w, t)
         \/ SessionBeat(w, t) \/ Progress(w, t) \/ Complete(w, t) \/ AbortTerminal(w, t) \/ ReOffer(t, w)
         \/ AutoAssign(t, w) \/ DrainHandoff(w, t)
    \/ \E w \in Workers : ClaimWrite(w) \/ AcceptWrite(w) \/ WorkerCrash(w) \/ WorkerRestart(w)
    \/ \E t \in Tasks : Reject(t) \/ UnownedProgress(t) \/ Age(t) \/ HbRead(t) \/ HbRepair(t) \/ Reaper(t)
         \/ CleanupSession(t) \/ RebootFail(t)
         \/ WakeRelease(t) \/ ProvisionFail(t) \/ RuntimeRecover(t)
         \/ StepRetryQueue(t) \/ StepCheckRetry(t) \/ StepRetryTask(t) \/ StepAbsorb(t) \/ Reopen(t)
    \/ HbWrite \/ HbResume \/ RebootRetry \/ ApiCrash \/ ApiBoot \/ BootTriage

Fairness ==
    /\ \A w \in Workers :
         /\ WF_vars(ClaimWrite(w)) /\ WF_vars(AcceptWrite(w)) /\ WF_vars(WorkerRestart(w))
         /\ \A t \in Tasks : WF_vars(PollStart(w, t)) /\ WF_vars(Complete(w, t))
              /\ WF_vars(RegisterSession(w, t)) /\ WF_vars(AcceptRead(w, t))
    /\ \A t \in Tasks : WF_vars(Age(t)) /\ WF_vars(HbRead(t)) /\ WF_vars(HbRepair(t))
         /\ WF_vars(Reaper(t)) /\ WF_vars(RebootFail(t)) /\ WF_vars(CleanupSession(t))
         /\ WF_vars(\E w \in Workers : AutoAssign(t, w))
    /\ WF_vars(HbWrite) /\ WF_vars(HbResume) /\ WF_vars(RebootRetry) /\ WF_vars(ApiBoot)
    /\ WF_vars(BootTriage)

Spec == Init /\ [][Next]_vars /\ Fairness

---------------------------------------------------------------------------
(* Properties                                                             *)

TypeOK ==
    /\ st \in [Tasks -> Status]
    /\ ver \in [Tasks -> 0..MaxVer]
    /\ sess \in [Tasks -> {"none", "live", "prelive", "dead"}]
    /\ bt \in [armed: BOOLEAN, hit: BOOLEAN, fired: BOOLEAN, dirty: BOOLEAN, created: BOOLEAN]
    /\ cut \in [Tasks -> {"none", "step", "cut", "queued", "retried", "absorbed"}]
    /\ ro \in 0..MaxReopens

\* S1: at most one worker executes a given task row.
OneRunner == \A t \in Tasks : Cardinality({w \in Workers : t \in running[w]}) <= 1

\* S2: at most one active (non-terminal) row per lineage. One root => global.
OneActive == Cardinality({t \in Tasks : st[t] \in Active}) <= 1

\* S3: a live, progressing task is never superseded or failed by recovery.
NoLiveKill == ~liveKill

\* S4 (safety form, current design): every superseded task has a child
\* outside the in-flight resume step. An API crash between supersede and
\* resume still breaks it; L2 is the recovery form the repair sweep (#1670)
\* satisfies. A relabelled workflow-step cut (#2892) is `superseded` by design
\* with no resume: its work continues in the step's retry or not at all.
SupersededHasResume ==
    \A t \in Tasks :
        (st[t] = "superseded" /\ cut[t] = "none" /\ ~(hb.pc = "resume" /\ hb.t = t))
            => \E s \in Tasks : par[s] = t

\* S5: accept only takes an offer made to the accepting worker.
AcceptOwnOffer == ~badAcc

\* S8 (#4718): a task that runs has an owner. Accept, claim and the stall sweep
\* all pass over an in_progress row with no agentId.
RunningOwned == \A t \in Tasks : st[t] = "in_progress" => own[t] # None

\* S6 (action): terminal is absorbing, but for two exits: since #2892 the
\* workflow engine moves a `failed` supersede cut to `superseded`, and since
\* #3951 a reopen moves a `failed` non-workflow task back to the queue.
TerminalAbsorbing ==
    [][\A t \in Tasks : st[t] \in Terminal =>
          \/ st'[t] = st[t]
          \/ st[t] = "failed" /\ cut[t] = "cut" /\ st'[t] = "superseded"
          \/ st[t] = "failed" /\ cut[t] = "none" /\ st'[t] \in {"pending", "unassigned"}]_vars

\* L1: the work is eventually finished (completed, skipped or failed) or given up by
\* recovery with a recorded failure; a lineage never sits forever with no
\* active row and no finished row.
Finished == \E t \in Tasks : st[t] \in {"completed", "failed", "skipped"}
EventuallyFinished == <>Finished
\* L2: a superseded task eventually has a resume (workflow-step cuts aside, as in S4).
SupersededGetsResume ==
    \A t \in Tasks : (st[t] = "superseded" /\ cut[t] = "none") ~> (\E s \in Tasks : par[s] = t)

\* S7 (#1973): the boot-triage gate creates a Lead task exactly when the boot
\* had a finding (reboot-interrupted, stalled, orphaned, superseded without
\* resume) or its findings were unreadable. A clean boot creates none.
BootTriageGate == bt.fired => (bt.created <=> (BOOT_TRIAGE_ALWAYS \/ bt.dirty))
\* L3 (#1973): a task the reboot sweep failed always reaches the Lead.
RebootFailReported == bt.hit ~> bt.created
EventuallyQuiet    == <>[](\A t \in Tasks : st[t] \notin Active)
=============================================================================
