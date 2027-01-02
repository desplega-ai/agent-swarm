# Findings: workflow run/step lifecycle model

Model: `Workflows.tla` (one run, trigger `T` fanning out to parallel branches that join on `M`,
retry `maxRetries = 1`, actors: initial walk, retry poller, heartbeat recovery, task-event
handlers, user cancel, user retry, crash). Code map: `ACTIONS.md`. Calibration: `CALIBRATION.md`
(2/2 historical bugs found).

## Summary

| | Count |
|---|---|
| Calibration bugs rediscovered | **2 / 2** (bf12ab53 / #1584, d4753302) |
| Counterexamples found on `main` @ `2180cd401` (CX1-CX7) | **7**, all fixed (#1666, #1675, #1678, #1673) |
| Confirmed by a bun test that failed on `main` | **7** (all now pass as plain `test`) |
| Open counterexamples on `main` @ `795526ca3` (CX8-CX10) | **3**, no repro test yet |
| Closed by #1832 (CX11) | **1** |
| Open counterexamples on `main` @ `eaf5d0cc1` (CX12 from #1832, CX13 pre-existing) | **2**, no repro test yet |
| Closed by #2377 (CX13) | **1** |
| Open counterexamples on `main` @ `7912fff73` (CX14 from #1926) | **1**, no repro test yet |
| Open counterexamples on `main` @ `77039db51` (CX15 from #2364) | **1**, no repro test yet |
| Partly closed by #3019 (CX8 before the poller claims the retry; repro `CX8: the join does not fire while a branch is pending its retry`) | **1** |
| Open counterexamples on `main` @ `1f28a0c91` (CX17, CX18, pre-existing, found by the new `JoinWaitsForRetry`) | **2**, no repro test yet |
| Closed by #3215 (the `Long.cfg` crash trace: a crash between the task insert and the park dispatched a second task) | **1** |
| Open counterexamples on `main` @ `22357a328` (CX19 from #3851) | **1**, no repro test yet |
| Closed by #4169 (the poller reviving a run a sibling failed; CX17) | **2** |
| Narrowed by #4169 (CX9 to a stale-walk residual; CX18 now revived by `E2`) | **2**, no repro test yet |
| Closed by #4167 (CX8, CX12, CX15, CX18, CX19, CX9's residual) | **6** |
| Open counterexamples on `main` @ `e0761bcd9` (CX20, pre-existing) | **1**, no repro test yet |
| Open counterexamples on `main` @ `0408c96340` (CX21, pre-existing) | **1**, no repro test yet |
| Open counterexamples on `main` @ `071284aee1` (CX22, pre-existing since #4404) | **1**, no repro test yet |
| Closed by #4724 (a crash between the insert of an approval request or a wait and the park raised a second one) | **1** |
| Dropped as model drift | **0** (false-positive rate 0 / 7) |

CX1-CX7 each have a repro in `src/tests/workflow-tla-races.test.ts`. The tests call the
production functions in trace order against a temp SQLite DB; a barrier executor holds a node
"in flight" where the trace interleaves with a running executor. Each was marked `test.failing`
while the bug existed; each fix PR flipped its test to `test`. On `795526ca3` the file is
8 pass / 0 fail / 0 `test.failing`.

## Status on `main` @ `795526ca3`

| CX | Fix | Flag now current | Fix config (holds) | Control (still finds it) |
|---|---|---|---|---|
| CX1 | #1666 | F1 `FixPollerRunGuard` | `Fix-CX1.cfg` | `Workflows.cfg` before this sync |
| CX2 | #1675 | F3 `FixConcurrentJoin`, F5 `FixUserRetryLive` | `Fix-CX2.cfg` | `Ctl-CX2.cfg` |
| CX3 | #1673 | F6 `FixJoinWaitsLive` | `Fix-CX3.cfg` | `Ctl-CX3.cfg` |
| CX4 | #1675 | F3 | `Fix-CX4.cfg` | `Ctl-CX4.cfg` |
| CX5 | #1678 | F4 `FixRecoveryRetry` | `Fix-CX5.cfg` | `Ctl-CX5.cfg` |
| CX6 | #1675 | F3 | `Fix-CX6.cfg` | `Ctl-CX6.cfg`, `Probe-input-await.cfg` |
| CX7 | #1673 | F6 | `Fix-CX7.cfg` | `Ctl-CX7.cfg` |

`Workflows.cfg` and `Long.cfg` now model `main` with F1, F3, F4, F5, and F6 on (F2 is not
implemented). They check `JoinWaitsForBranches` instead of `JoinWaitsForAll`, because #1673
lets a terminally failed branch join (partial failure). With those flags, TLC finds CX8-CX10
below. Each trace was checked against the code by reading it; none has a bun repro yet.

### CX8: the join fires while a branch is waiting for, or running, its retry

`executeStep` reports a step that failed with a retry pending as `completed` with no successors,
so the walk adds the branch to `completedNodeIds` (`engine.ts:405` on `80949f9aa`). When a sibling branch
completes, the F6 batch gate sees that branch in `completedNodeIds` and runs `M`, even when the
retry poller has already claimed the branch and is executing it. `M` runs without the branch's
output. This is the gap F2 (`FixPendingRetryGate`) was proposed for.

- Property: `JoinWaitsForBranches` (Inv3c). 16,466 distinct states, 26-state trace, `Workflows.cfg`.
- Trace: `… XDedup (A) → XRun → XFail (A retry pending) → P1 → WPick → XDedup (B) → P2 → P3 → P4 (A running, poller) → XRun → XCkOk (B) → WBatchEnd → WPick → XDedup (M, A still running)`
- `JoinWaitsForAll` (not claimed on `main`) fails earlier on the same root, with the retry not yet claimed: 4,717 distinct states, depth 20.
- #3019 (F12) closes the window before `P4`: a retry-pending branch now holds the join. The trace above, where the poller already runs `A`, is still reachable (see "Sync with #2999 and #3019").

### CX9: a user retry re-executes a branch that is pending its own retry

`A` fails with a retry pending; async branch `B`'s task fails and fails the run. The user retries.
`retryFailedRun` drops nodes whose step is `running` or `waiting` (F5), but not a node with a
retry-pending row, so it walks `A` and inserts a new `A` row. The poller then claims the old
`A` row (the run is `running` again): two executions of `A`.

- Invariant: `AtMostOneExecuting` (Inv2). 332,267 distinct states, 31-state trace, `Workflows.cfg`
  with `CompletedRunQuiescent`, `JoinWaitsForBranches` removed so TLC reaches it.
- Trace: `… XFail (A retry pending) → P1 → P2 → P3 → TaskFinish(B fail) → E1 → EF (run failed) → U1 → U2 → WStart → WPick → XDedup (new A) → P4 (old A running)`
- #4169 (F15) narrows it: `U2` now disarms every queued retry before its walk, so the poller can no longer claim the old row. A residual trace remains where a stale walk inserts the retry-pending row after `U2` (see "Sync with #4169").

### CX10: a stale walk's finalizer completes a run the user just retried

`A` exhausts its retry in the poller and fails the run before the initial walk dedups `B`, so
that dedup halts and the walk heads for its finalizer. The user
retries: `U2` resets the failed row to `pending` and sets the run `running`. The initial walk now
reaches its finalizer, which sees a `running` run with no waiting, running, or retry-pending row
(it does not count `pending`) and marks it `completed`. The retry walk then halts on the completed
run, so the user's retry never executes.

- Invariant: `CompletedRunQuiescent` (Inv4). 78,914 distinct states, 27-state trace, `Workflows.cfg`
  without `JoinWaitsForBranches`.
- Trace: `… P4 (A running) → P5 → P7 → P10 (run failed) → XDedup (B halted) → WBatchEnd → U1 → U2 (A pending, run running) → WFinal (run completed)`
- Related to the third fix-model gap below (the orphaned `pending` row).

A fourth trace needs a crash: `Long.cfg` (BFS, 19,342 distinct states, depth 21) finds
`AtMostOneExecuting` when the process crashes after an async executor dispatched its task but
before `checkpointStepWaiting`. F3 deliberately lets recovery re-run a `running` row nobody owns,
so the node dispatches a second task. This is at-least-once delivery at a crash, not a race
between live actors.

## Sync with #1832 (`main` @ `eaf5d0cc1`)

#1832 makes an agent-task step honor `node.retry` when its task fails. The `task.failed` handler
and the recovery sweep both call `scheduleTaskStepRetry`: one transaction that claims the step
while it is `waiting` and still bound to the failed task, detaches the task, and queues the row
for the retry poller. `finalizeOrWait` now counts a retry-pending row as live. The spec models
this as F7 `FixTaskRetry` (actions `ER`, `H7R`, the `ownerTaskId` fence on `H7`/`H8`, task
generations per row). F7 is on in `Workflows.cfg` and `Long.cfg`.

### CX11 (closed by #1832): finalizeOrWait completes a run while a sibling is pending retry

Leaf `A` is an agent task, sibling `B` fails in the walk with a retry pending. `A`'s task
completes; `finalizeOrWait` saw no `waiting` row and marked the run `completed`, stranding `B`'s
retry. #1832 counts a `failed` row with `nextRetryAt` as live.

- `Ctl-CX11.cfg` (F7 off): `CompletedRunQuiescent` violated. Trace: `… XCkWait (A waiting) → TaskFinish(A ok) → E1 → E2 → XFail (B retry pending) → EFin (run completed)`.
- `Fix-CX11.cfg` (F7 on, no sweeps): holds, 78,384 distinct states.

### CX12 (opened by #1832): recovery and the poller both execute an agent-task step whose task failed mid-sweep

`A` and `B` are agent tasks (leaves). `B`'s task completes; `E2` sets the run `running` and has
not finalized yet, and no walk is active. A heartbeat sweep reads the run: `A` is `waiting`, not
completed and not retry-pending, so `findReadyNodes` returns it. Before the walk dedups `A`,
`A`'s task fails and `task.failed` queues its retry (step `failed` + `nextRetryAt`).
`getCurrentStepForNode` memoizes only `running`/`waiting`/`completed` rows, so the recovery walk
inserts a new `A` row and executes it, and the poller claims the old row: two executions.
Before #1832 the failure failed the run, and the recovery walk's dedup halted.

- Invariant: `AtMostOneExecuting` (Inv2). `Probe-task-retry.cfg`, 630,500 distinct states, depth 36.
- Trace: `… XCkWait (A, B waiting) → WRet → TaskFinish(B ok) → TaskFinish(A fail) → E1 → E2 (run running) → H1 → H2 (A ready) → H3 → WStart → E1 → ER (A retry pending) → P1 → P2 → P3 → P4 (old A running) → WPick → XDedup (new A)`
- The same path reaches CX8 with converging branches: an async branch whose retry is queued by
  `task.failed` lets the join fire (`Workflows.cfg` with `BranchOutcomes = {"async"}`,
  `JoinWaitsForBranches`, 142,080 distinct states). Before #1832 only a sync `XFail` reached CX8.

### CX13 (pre-existing, found during this sync): finalizeOrWait completes a cancelled run

`finalizeOrWait` has no run-status guard. A leaf agent task completes, `E2` sets the run
`running`, the user cancels, then `finalizeOrWait` writes `completed` over `cancelled`. Not
introduced by #1832; no earlier config combined leaves, async branches, and cancel.

- Property: `TerminalRunStaysQuiet` (Inv1). `Probe-cancel-finalize.cfg`, 954 distinct states, depth 20.
- Trace: `… XCkWait (B waiting) → TaskFinish(B ok) → E1 → E2 (run running) → Cancel → EFin (run completed)`
- Closed by #2377 (F9 `FixCancelTree`): `finalizeOrWait` now returns unless the run is `running`
  or `waiting`. `Fix-CX13.cfg` holds; `Probe-cancel-finalize.cfg` (F9 off) is the control.

## Sync with #1926 fail-closed write (`main` @ `7912fff73`)

#1926 seals the exact run context and step outputs into `*_replay` columns. Reads open them
lazily; when a sealed copy cannot be opened (missing or rotated `SECRETS_ENCRYPTION_KEY`,
corrupt ciphertext), `failRunOnUnreadableReplay` writes the claimed step `failed`, then the run
`failed`. Both writes are `WHERE id = ?` with no status guard, and they are separate awaits after
the read. The spec models this with the `ReplayUnreadable` constant and one alternative action
per read site (ACTIONS.md, "Unreadable replay state"). `ReplayUnreadable` is `FALSE` in every
earlier config, which keep their verdicts; every config that holds keeps its exact state count.

### CX14 (opened by #1926): the fail-closed write turns a cancelled or completed run into failed

Leaf `A` is an agent task. Its task completes, and the `task.completed` handler passes its
checks (run `waiting`, step `waiting`, task still bound). Its `run.context` read then throws.
Before `failRunOnUnreadableReplay` writes, the user cancels the run, which cancels `A`. The
handler then writes `A` `cancelled -> failed` (or `A` is already `failed` when the cancel lands
between the two writes) and the run `cancelled -> failed`. The cancel is lost: the run reads as
failed and is open to a user retry.

- Property: `TerminalNeverFails` (Inv1b). `Probe-replay-unreadable.cfg`, 1,408 distinct states, depth 20.
- Trace: `… XCkWait (A waiting) → TaskFinish(A ok) → E1 → E2Unreadable (context read throws) → Cancel (run cancelled) → RFStep (A failed) → RFRun (run failed)`
- Without cancel (same config, `UserCancel = FALSE`, 4,010 distinct states) the target is a
  completed run: `E2` claims `A` and sets the run `running`; with no successors it does not take
  `activeWalks`, so a sweep passes `H1`, and its `run.context` read throws (`H2Unreadable`);
  `EFin` completes the run; `RFRun` writes `completed -> failed`. Trace:
  `… XCkWait (A waiting) → TaskFinish(A ok) → E1 → WBatchEnd → WRet → E2 (run running) → H1 → H2Unreadable → EFin (run completed) → RFRun (run failed)`
- Control: `Probe-replay-unreadable-control.cfg` (`ReplayUnreadable = FALSE`) holds, 13,005
  distinct states. The violation needs the new path.
- A guard of the shape the other terminal writers use (`run.status IN (running, waiting)` on the
  run write, `status NOT IN (completed, cancelled)` on the step write, in one transaction) would
  close it. Not fixed here: this PR changes the spec only.

## Counterexamples

Traces are TLC's shortest (BFS) counterexample, as action names from `ACTIONS.md`. To surface the
next bug, each run after CX1 turned on the fix flags for the bugs already found.

### CX1: the retry poller re-executes a failed step of a cancelled run

`cancelWorkflowRun` treats a `failed` row as terminal and skips it, leaving its `nextRetryAt`.
`getRetryableSteps` has no run-status filter, and the poller flips the row to `running` and
re-runs the executor inside the cancelled run. When that step has no successors, the poller then
writes `completed` over `cancelled`.

- Invariant: `TerminalRunStaysQuiet` (Inv1). 1,665 distinct states, 18-state trace, config `Workflows.cfg`.
- Trace: `IStart → WStart → … → XFail (A failed, retry pending) → P1 → P2 → P3 → Cancel → P4 (A running in a cancelled run)`
- Test: `CX1: the retry poller does not re-execute a failed step of a cancelled run` (A runs twice on `main`). This is the §1 candidate from the design doc.

### CX2: a user retry re-executes a branch the live walk is still running

Branch `B` (async) fails while branch `A` is still executing in the initial walk. The user retries
the failed run. `retryFailedRun` builds its node list with `findReadyNodes`, which only excludes
nodes with a *completed* step, so `A` is walked again. The dedup transaction keys on the row
count, so the second `A` gets a new key and a second execution.

- Invariant: `AtMostOneExecuting` (Inv2). 21,082 distinct states, 23-state trace. Flags: `FixPollerRunGuard`.
- Trace: `… XCkWait (B waiting) → WPick → TaskFinish(B fail) → E1 → EF (run failed) → U1 → U2 (run running) → XDedup (A) → WStart → WPick → XDedup (second A)`
- Test: `CX2: a user retry does not re-execute a branch the live walk is still running`.

### CX3: the join fires, and the run completes, while a sibling branch is still executing

`B` is an agent task and finishes while `A` is still executing (or still dispatching its own
task). The completion handler walks `M`. The seed gate only waits for predecessors that have an
*active edge to `M`*, and `A` has not produced one yet (it is neither completed nor waiting), so
`M` runs with `A`'s output missing. The walk then finalizes the run as `completed` with `A` still
running.

- Invariant: `CompletedRunQuiescent` (Inv4) and `JoinWaitsForAll` (Inv3b). 34,817 distinct states, 27-state trace. Flags: `FixPollerRunGuard`, `FixUserRetryLive`.
- Trace: `… XCkWait (B waiting) → WPick → XDedup (A running) → TaskFinish(B ok) → E1 → E2 → WStart → WPick → XDedup (M) → XRun → XCkOk → WBatchEnd → WFinal (run completed, A running)`
- Also found by the d4753302 control config with async-only branches (A still dispatching).
- Test: `CX3: an async branch completing does not fire the join while a sibling branch is still executing`.

### CX4: two branch completions racing to the join execute it twice (d4753302 regression)

Both task handlers commit their claim before either walks `M`. Both walks see both branches
completed, both pass the seed gate, and both INSERT an `M` row. d4753302 fixed this with a
per-run `resumeQueues` chain; `e256c72bd` removed it on the grounds that the walkGraph gate is
sufficient. It is not: the gate is a read outside the dedup transaction.

- Invariant: `AtMostOneExecuting` / `ExecutesOnce` (Inv2/Inv3). 220,493 distinct states, 28-state trace.
- Trace: `… TaskFinish(A) → TaskFinish(B) → E1 → E1 → E2 → E2 → WStart → WPick → XDedup (M) → WStart → WPick → XDedup (second M)`
- Test: `CX4: two branch completions racing to the join execute it once`.

### CX5: heartbeat recovery re-walks a step that is waiting for its retry

`A` failed with a retry pending, `B` completed, the walk ended and left the run `running` (the
finalizer keeps it running for the pending retry). The next heartbeat sweep sees a running, idle
run; `findReadyNodes` returns `A` (not completed), so recovery executes `A` again. The poller
then retries the original row: three executions for one retry.

- Invariant: `AtMostOneExecuting` (Inv2). 338,137 distinct states, 29-state trace.
- Trace: `… XFail (A retry pending) → WBatchEnd → WFinal (run stays running) → WRet → H1 → H2 → P1 → P2 → H3 → WStart → WPick → XDedup (A) → P3 → P4 (original A running)`
- Test: `CX5: heartbeat recovery leaves a step that is pending retry to the retry poller`.

### CX6: heartbeat recovery walks a run whose trigger is still resolving inputs

`startWorkflowExecution` commits the run as `running`, then awaits
`resolveRenderedWorkflowInputs` before `walkGraph` registers the walk in `activeWalks`. A sweep
in that window sees a running run with no live walk and walks the trigger node; the trigger's
own walk then runs it again.

- Invariant: `AtMostOneExecuting` (Inv2). 543 distinct states, 12-state trace. Config
  `Probe-input-await.cfg` (`InputAwait = TRUE`, instant branches, no user actions).
- Trace: `IStart → H1 → H2 → H3 → IWalk → WStart → WStart → WPick → XDedup (T) → WPick → XDedup (second T)`
- Test: `CX6: heartbeat recovery does not walk a run whose trigger is still resolving inputs`.

### CX7: the walk finalizer completes a run while the retry poller is executing a step

Branch `A` fails with a retry pending while branch `B` is still executing. The poller claims `A`
(`running`, `nextRetryAt` cleared). `B` finishes and the walk's finalization transaction checks
only for `waiting` steps and retry-pending `failed` steps, so it marks the run `completed` with
`A` running. Found by TLC while checking the CX1 fix (`Fix-CX1.cfg` with the fix on).

- Invariant: `CompletedRunQuiescent` (Inv4). 1,015 distinct states, 22-state trace.
- Trace: `… XFail (A retry pending) → P1 → P2 → P3 → P4 (A running) → WPick → XDedup (B) → XRun → XCkOk → WBatchEnd → WFinal (run completed, A running)`
- Test: `CX7: the walk finalizer does not complete a run while the retry poller is executing a step`.

## Root causes

1. **Dead dedup.** `executeStep` keys the step on `COUNT(*)` of the node's rows, so the key is
   always new and the memo branch never fires. Any second walker that reaches a node creates a
   second row and a second execution (CX2, CX4, CX5, CX6).
2. **Guards that are process-local or read outside the write.** `activeWalks` does not cover the
   retry poller, the task handlers between claim and walk, or the trigger before `walkGraph`
   (CX5, CX6). The seed gate is a read outside the dedup transaction (CX4).
3. **"Not completed" used as "ready".** `findReadyNodes` and the seed gate ignore nodes that are
   running, waiting on a retry, or not yet reached (CX2, CX3, CX5).
4. **Retry-pending rows look terminal.** `failed` with `nextRetryAt` is terminal for cancel, live
   for the poller (CX1).
5. **Finalizers that ignore `running` rows.** The walkGraph finalizer and recovery treat a step
   the poller is executing as settled (CX7).

## Fix-model iterations (not bugs on main)

Checking the proposed fixes together surfaced three gaps in the *fixes*, each corrected in the
spec before the fix PRs:

- Excluding retry-pending nodes from recovery (`FixRecoveryRetry`) exposes recovery's blind
  `run -> completed` when nothing is ready (`recovery.ts:89-95`). The fix must finalize through a
  guarded transaction.
- Waiting on predecessors with a live step is not enough for CX3: a branch that was routed to
  but has not inserted its row yet must also hold the join (`Awaited` in the spec).
- `retryFailedRun` resets the failed row to `pending`, and the walk then inserts a *new* row, so
  the `pending` row is orphaned. A fix that treats `pending` as live parks the run in `waiting`
  forever. Any fix touching liveness must ignore or clean that row.

## Model checking runs

| Run | Config | Result | Distinct states | Depth | Wall |
|---|---|---|---|---|---|
| Current guards | `Workflows.cfg` | CX1 | 1,665 | 19 | 1 s |
| Calibration bf12ab53 | `Cal-bf12ab53.cfg` | found | 371 | 19 | <1 s |
| Calibration d4753302 | `Cal-d4753302.cfg` | found | 4,375 | 33 | 1 s |
| All proposed fixes, 2 branches | `Workflows.cfg` + all `Fix*` | fix-model gap (3rd bullet above) | 47,935,264 | 53 | 8 min 30 s |
| Long run, simulation | `Long.cfg` (3 branches, maxRetries 2, 2 sweeps, 1 crash), `-simulate -depth 120 -continue`, 16 workers | 1,456 violating traces | 310,647,742 states generated (simulation does not dedupe) | ≤120 | 19 min 30 s |
| Long run, BFS | `Long.cfg` | CX1 | 5,385 | 19 | 4 s |

Re-run on `main` @ `795526ca3` (tla2tools 1.8, BFS). Distinct states at a violation vary with `-workers`; a rerun at 4 workers found the `Workflows.cfg` and `Long.cfg` violations at 32,667 and 12,282.

| Config | Result | Distinct states | Depth |
|---|---|---|---|
| `Workflows.cfg` (current flags) | `JoinWaitsForBranches` violated (CX8) | 16,466 | 26 |
| `Long.cfg` (current flags) | `AtMostOneExecuting` violated (crash trace above) | 19,342 | 21 |
| `Cal-bf12ab53.cfg` / control | found / holds | 113 / 160 | 14 / 27 |
| `Cal-d4753302.cfg` / control | found / found (CX4, see CALIBRATION.md) | 4,292 / 2,856 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | 36-47 |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 809 / 2,055 / 29,904 / 6,466 / 116 / 965 | 12-29 |
| `Probe-input-await.cfg` | CX6 found | 119 | 12 |

Re-run on `main` @ `80949f9aa` (tla2tools 1.8, BFS, `-workers auto -deadlock`) after syncing with #1706 and #1715. Neither PR changes a modelled guard, so the `.tla` and `.cfg` files are unchanged and every config gives the same verdict as on `795526ca3`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 30,087 | 24 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 22,331 | 20 |
| `Cal-bf12ab53.cfg` / control | found / holds | 415 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,266 / 3,165 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 2,073 / 2,451 / 23,232 / 9,507 / 506 / 1,326 | 22 / 21 / 28 / 29 / 12 / 27 |
| `Probe-input-await.cfg` | CX6 found | 791 | 12 |

The long simulation on `main` @ `2180cd401` with 3 branches produced 1,456 violating traces: 1,438
`TerminalRunStaysQuiet`, 11 `JoinWaitsForAll`, 3 `ExecutesOnce`, 2 `AtMostOneExecuting`,
2 `CompletedRunQuiescent`. No new property failed. Individual simulation traces were not triaged
one by one; the BFS traces above are the ones mapped to code and tests.

Liveness (`EventuallySettles`, Inv5) is defined but not checked in these configs; the safety
bugs above make it moot until they are fixed.

Re-run on `main` @ `eaf5d0cc1` (tla2tools 2.19, BFS, `-workers auto`) after syncing with #1832.
With F7 off, every `Fix-CX1` .. `Fix-CX7` config gives the same distinct-state count as before,
so the refactor (task generations, per-generation handler threads) is behavior-preserving.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 29,695 | 24 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 9,698 | 19 |
| `Cal-bf12ab53.cfg` / control | found / holds | 413 / 160 | 18 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,919 / 3,150 | 33 / 34 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,562 / 2,883 / 24,936 / 9,033 / 435 / 1,156 | 25 / 22 / 31 / 33 / 20 / 30 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,311 | - / 21 |
| `Probe-task-retry.cfg` | CX12 found | 630,500 | 36 |
| `Probe-cancel-finalize.cfg` | CX13 found | 954 | 20 |
| `Probe-input-await.cfg` | CX6 found | 458 | 20 |


Re-run on `main` @ `262770f33` (tla2tools 2.19, BFS, `-workers auto`) after syncing with #1926.
#1926 adds a fail-closed write path for an unreadable replay state, which the model does not
reach (see ACTIONS.md), so the `.tla` and `.cfg` files are unchanged and every config gives the
same verdict as on `eaf5d0cc1`. `src/tests/workflow-tla-races.test.ts`: 8 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 24,568 | 23 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 16,193 | 19 |
| `Cal-bf12ab53.cfg` / control | found / holds | 392 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,463 / 3,033 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,169 / 2,541 / 19,565 / 6,037 / 384 / 1,147 | 22 / 19 / 30 / 32 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,162 | - / 20 |
| `Probe-task-retry.cfg` | CX12 found | 492,241 | 34 |
| `Probe-cancel-finalize.cfg` | CX13 found | 861 | 18 |
| `Probe-input-await.cfg` | CX6 found | 510 | 12 |

Re-run on `main` @ `7912fff73` (tla2tools 2.19, BFS, `-workers auto`) after modelling the #1926
fail-closed write. Every earlier config sets `ReplayUnreadable = FALSE` and gives the same
verdict as on `262770f33`; every config that holds has the same distinct-state count.
`src/tests/workflow-tla-races.test.ts`: 8 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 22,558 | 26 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 14,116 | 18 |
| `Cal-bf12ab53.cfg` / control | found / holds | 336 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,881 / 2,512 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 2,307 / 2,634 / 30,220 / 7,710 / 533 / 947 | 22 / 19 / 29 / 32 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,415 | - / 20 |
| `Probe-task-retry.cfg` | CX12 found | 604,546 | 34 |
| `Probe-cancel-finalize.cfg` | CX13 found | 773 | 17 |
| `Probe-input-await.cfg` | CX6 found | 309 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,408 / 13,005 | 20 / - |

## Sync with #2030 (`main` @ `c7baedb48`)

#2030 adds a `sub-workflow` node: the step starts a child run, parks `waiting`, and resumes
through `resumeFromChildRun` from three places: the `workflow.child.finished` event, an inline
call right after the park, and a new heartbeat case (Case 5) with no run-status filter. The new
`ChildRunResume` constant models it (see ACTIONS.md, "Sub-workflow steps"). Every other config
sets it `FALSE` and gives the same verdict as on `7912fff73`; every config that holds has the
same distinct-state count. `src/tests/workflow-tla-races.test.ts`: 8 pass / 0 fail / 0
`test.failing`; `src/tests/workflow-sub-workflow.test.ts`: 12 pass / 0 fail.

`Probe-child-run.cfg` (two leaf branches, every branch a sub-workflow step, no crash, no user
actions) holds every invariant and property: the three resume paths race only through the
step CAS, so at most one claims the row. Its control, the same graph with agent-task steps,
finds CX12: a sub-workflow step has no task retry, so the poller never claims it. A converging
variant (`Branches = {"A", "B"}`, `Converge = TRUE`, `MaxSteps = 5`) also holds, 111,336
distinct states. With a crash, both values reach the open crash traces (`AtMostOneExecuting`,
`CompletedRunQuiescent`), so the probe leaves crashes out.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 26,661 | 25 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 12,844 | 18 |
| `Cal-bf12ab53.cfg` / control | found / holds | 405 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,605 / 3,216 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,878 / 2,607 / 33,328 / 9,508 / 475 / 928 | 23 / 19 / 28 / 32 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,141 | - / 20 |
| `Probe-task-retry.cfg` | CX12 found | 944,972 | 34 |
| `Probe-cancel-finalize.cfg` | CX13 found | 1,023 | 18 |
| `Probe-input-await.cfg` | CX6 found | 339 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,437 / 13,005 | 19 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 14,004 / 176,483 | - / 34 |

## Sync with #2077 (`main` @ `ba5bb0d79`)

#2077 adds a read path only: `GET /api/workflow-runs/{id}` now returns the parent run and
`sub-workflow` step of a child run (`getWorkflowRunParent`, a single `SELECT`), and
`rowToWorkflowRun` exposes `parentStepId`. No guard, write path or ordering changes, so the
`.tla` and `.cfg` files are unchanged; ACTIONS.md re-pins the `db.ts` and `workflow-runs.ts`
line numbers. Every config gives the same verdict as on `c7baedb48`, and every config that
holds has the same distinct-state count. `src/tests/workflow-tla-races.test.ts` +
`src/tests/workflow-sub-workflow.test.ts`: 21 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 26,760 | 23 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 17,568 | 18 |
| `Cal-bf12ab53.cfg` / control | found / holds | 343 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,697 / 3,222 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,823 / 2,136 / 30,015 / 8,172 / 514 / 1,094 | 22 / 20 / 29 / 32 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,208 | - / 20 |
| `Probe-task-retry.cfg` | CX12 found | 543,298 | 34 |
| `Probe-cancel-finalize.cfg` | CX13 found | 880 | 17 |
| `Probe-input-await.cfg` | CX6 found | 416 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,178 / 13,005 | 19 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 14,004 / 145,327 | - / 34 |

## Sync with #2257 and #2262 (`main` @ `746b6bb81`)

#2257 adds a run-status check to `checkpointPortStepAndResolveSuccessors`: the claim now
re-reads the run inside its transaction and claims only while the run is `waiting` or
`running`. With `ChildRunResume`, `E2` and `H11` carry that guard, so a child resume no longer
completes its step and sets a `failed` run back to `running` after its pre-check passed. Its
other change, `recoverResolvedWaitState`, replays a wait resolved before a crash; wait nodes
are not modelled. #2262 gives an agent-task node without `retry` one retry when its task was
cut by a supersede. Every model branch already has a retry policy (`MaxRetries >= 1`), so
`ER` and `H7R` already over-approximate it, and the claim transaction is unchanged.

Only `Probe-child-run.cfg` sets `ChildRunResume`, so it is the only config whose state space
changes (14,004 to 13,564 distinct states, still holds). Its converging variant also holds,
107,448 distinct states. Every other config gives the same verdict as on `ba5bb0d79`, and every
other config that holds has the same distinct-state count. `src/tests/workflow-tla-races.test.ts`
+ `src/tests/workflow-sub-workflow.test.ts`: 21 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 23,675 | 23 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 16,905 | 19 |
| `Cal-bf12ab53.cfg` / control | found / holds | 364 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,708 / 3,170 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 2,227 / 2,143 / 33,024 / 7,392 / 333 / 1,235 | 22 / 20 / 29 / 32 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,262 | - / 20 |
| `Probe-task-retry.cfg` | CX12 found | 581,380 | 34 |
| `Probe-cancel-finalize.cfg` | CX13 found | 591 | 17 |
| `Probe-input-await.cfg` | CX6 found | 480 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,204 / 13,005 | 20 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 13,564 / 207,856 | - / 34 |

## Sync with #2290 (`main` @ `136c08d31`)

#2290 adds a `system-one-extraction` node type. In `engine.ts` it only widens the two System One
pre-dispatch guards (`systemOneRetryViolations`, `strictUnresolved`) from `system-one-decision`
to both System One node types, and keeps the extraction `fields` / `images` config typed during
interpolation. The guards still fail the step with no retry before `executor.run`, which `XFail`
already covers; the model does not distinguish node types, and the extraction executor is a
synchronous executor covered by `XRun` / `XCkOk` / `XFail`. The `.tla` and `.cfg` files are
unchanged. ACTIONS.md is re-pinned to `136c08d31`, with stale `db.ts` lines corrected.

Re-run with tla2tools 2.19, BFS, `-workers auto`. Every config gives the same verdict as on
`746b6bb81`, and every config that holds has the same distinct-state count. Distinct states at a
violation vary with worker scheduling. `src/tests/workflow-tla-races.test.ts` +
`src/tests/workflow-sub-workflow.test.ts`: 21 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 23,057 | 25 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 21,610 | 20 |
| `Cal-bf12ab53.cfg` / control | found / holds | 451 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 3,963 / 2,703 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,449 / 2,448 / 30,259 / 7,807 / 461 / 1,093 | 22 / 18 / 28 / 29 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,094 | - / 20 |
| `Probe-task-retry.cfg` | CX12 found | 1,220,960 | 34 |
| `Probe-cancel-finalize.cfg` | CX13 found | 711 | 17 |
| `Probe-input-await.cfg` | CX6 found | 553 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,391 / 13,005 | 18 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 13,564 / 464,894 | - / 34 |
| `Probe-child-run.cfg` converging variant | holds | 107,448 | - |

## Sync with #2314 and #2316 (`main` @ `92fc18110`)

#2314 lets any executor run as a foreach body and #2316 adds the foreach concurrency cap,
failure policies and attempt-row retry. The model has no `foreach` node, so the item drive,
the heartbeat Case 6 re-drive and the item settlement paths are not reachable (ACTIONS.md, "Not
modelled: foreach fan-outs"). Two changes reach modelled actions:

- `resumeFromChildRun` now reads the sealed `run.context` before both branches, so a failed
  child can fail closed too. `E2Unreadable` is enabled from `eF` and `H11Unreadable` from
  `h12` (only with `ChildRunResume` and `ReplayUnreadable`). New `Probe-child-run-unreadable.cfg`
  (`Probe-replay-unreadable.cfg` with `ChildRunResume = TRUE`) finds the known CX14
  (`TerminalNeverFails`); with no property checked the new read site grows its state space from
  28,897 to 48,514 distinct states, so the path is reachable.
- `retryFailedRun` picks the first node whose latest row is `failed` instead of the first
  `failed` row, so an older failed row of a node with a newer row is no longer retried. `U1`
  now selects by `LatestFailed`. No config that holds changes its distinct-state count.

Re-run with tla2tools 2.19, BFS, `-workers 4`. Every config gives the same verdict as on
`136c08d31`, and every config that holds has the same distinct-state count.
`src/tests/workflow-tla-races.test.ts` + `src/tests/workflow-sub-workflow.test.ts`: 21 pass /
0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 29,196 | 24 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 12,667 | 18 |
| `Cal-bf12ab53.cfg` / control | found / holds | 174 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,560 / 2,413 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,076 / 1,712 / 29,354 / 7,709 / 362 / 982 | 22 / 18 / 30 / 32 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 780 | - / 20 |
| `Probe-task-retry.cfg` | CX12 found | 457,930 | 34 |
| `Probe-cancel-finalize.cfg` | CX13 found | 559 | 17 |
| `Probe-input-await.cfg` | CX6 found | 312 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,066 / 13,005 | 20 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 13,564 / 338,173 | - / 34 |
| `Probe-child-run-unreadable.cfg` (new) | CX14 found | 1,151 | 19 |

## Sync with #2364 (`main` @ `77039db51`)

#2364 keeps one child run per `sub-workflow` invocation across crashes and retries. New fix
flag F8 `FixStepFence` models it (ACTIONS.md, "Fix flags"); it is `TRUE` in the current-code
configs and `FALSE` in the calibration, `Fix-*`, `Ctl-*`, `Probe-cancel-finalize` and
`Probe-input-await` configs, which give the same verdicts and, where they hold, the same
distinct-state counts as on `92fc18110`. What changed in the model:

- Every executor result write is fenced on the claim (step `running` with the claimed
  `retryCount`, run `running`/`waiting`): `XCkOk`, `XFail`, `P6`, `P7`. A stale execution writes
  nothing and its walk sees `failed`. An exhausted failure writes the step and the run in one
  transaction, so `P10` is pre-F8 only.
- With `ChildRunResume`: an orphaned `running` sub-workflow row is re-claimed instead of getting a
  new row (`XDedup`, `XChild`); a child is started only while its attempt still runs and is
  reused by a second call of the same attempt (`ChildStart`); `resumeFromChildRun` settles in one
  transaction on the current attempt's child and retries a failed child (`EC`, `HC`); the poller
  re-arms the resume after its park (`P8`); and heartbeat Case 7 re-walks orphaned rows
  (`H14`-`H17`). `AtMostOneExecuting` counts the child, not the executor call, for these nodes.
- Run creation commits the run with its context while the run is already held, after the inputs
  resolve, so the `IWalk` window (`InputAwait`) and the readiness-preflight window no longer
  exist on `main`. `Probe-input-await.cfg` now models older code.

New probes: `Probe-child-run-crash.cfg` (one sub-workflow branch, one crash, boot sweep only)
holds; its control (F8 off) finds the bug #2364 fixes, a second row and a second child after a
crash (`… XRun (A child started) → Crash → H1 → H2 → H3 → … → XDedup (second A row)`).
`Probe-child-run.cfg` still holds with the larger F8 state space. `src/tests/workflow-tla-races.test.ts`
+ `src/tests/workflow-sub-workflow.test.ts`: 40 pass / 0 fail / 0 `test.failing`.

### CX15 (opened by #2364): the Case 7 sweep re-walks a row that parked and was queued for retry

Leaf `A` is a `sub-workflow` step. A periodic sweep's Case 7 query snapshots `A` while its
executor is still running. `A` then parks, its child fails, and the resume schedules a retry
(`A` failed, `nextRetryAt` set). The sweep re-checks only `isWorkflowRunActive`,
`isStepExecuting` and the run status, all of which pass, and walks `A`. `executeStep` re-claims
only a `running` row, so it inserts a second `A` row and starts a child for it, while the retry
poller claims the first row and starts that attempt's child: two children for one node.

- Invariant: `AtMostOneExecuting` (Inv2). `Probe-orphan-sweep.cfg` (one branch, no crash, one
  sweep), 4,651 distinct states, depth 35.
- Trace: `… XRun (A child started) → H14 (A running) → XCkWait (A waiting) → WRet → H15 → TaskFinish(A fail) → E1 → H16 → H17 (walk [A]) → WStart → EC (A retry pending) → XDedup (second A row) → XRun → P1 → P4 → P5 (retry child)`
- `Probe-child-run.cfg` does not reach it: `MaxSteps = 3` leaves no room for a second `A` row.
- Re-checking that the row is still the node's latest `running` row right before the walk, or
  dropping retry-pending nodes as Case 1 does (F4), would close it. Not fixed here: this PR
  changes the spec only.

Re-run with tla2tools 2.19, BFS, `-workers 8` (`-workers 4` for the three one-branch probes).

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 33,463 | 26 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 14,590 | 19 |
| `Cal-bf12ab53.cfg` / control | found / holds | 305 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 3,933 / 3,031 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,511 / 2,419 / 34,638 / 7,453 / 661 / 1,043 | 22 / 18 / 29 / 32 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 686 | - / 20 |
| `Probe-task-retry.cfg` | CX12 found | 1,009,160 | 34 |
| `Probe-cancel-finalize.cfg` | CX13 found | 826 | 17 |
| `Probe-input-await.cfg` | CX6 found | 370 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,284 / 12,899 | 20 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 4,063,408 / 392,025 | - / 34 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,615 | 18 |
| `Probe-child-run-crash.cfg` / control (new) | holds / #2364 bug found | 9,444 / 485 | - / 18 |
| `Probe-orphan-sweep.cfg` (new) | CX15 found | 4,651 | 35 |

`Probe-replay-unreadable-control.cfg` drops from 13,005 to 12,899 distinct states: with F8 a
stale executor write no longer lands, so fewer states are reachable. It still holds.

## Sync with #2370, #2377 and #2380 (`main` @ `ace735ed8`)

#2377 cancels a run's whole child tree and keeps it stopped. New fix flag F9 `FixCancelTree`
models what reaches a one-run model (ACTIONS.md, "Fix flags"); it has F8's `TRUE`/`FALSE` split,
plus `TRUE` in `Probe-child-run-crash-control.cfg`. What changed in the model:

- `finalizeOrWait` (`EFin`, `H13`) returns unless the run is `running` or `waiting`. This closes
  CX13: new `Fix-CX13.cfg` (`Probe-cancel-finalize.cfg` with F9 on) holds, 3,937 distinct states,
  and `Probe-cancel-finalize.cfg` still finds it.
- `Cancel` cancels every open task of the run and drops the queued retry of every `failed` row
  (`nra` FALSE). An already cancelled run is swept again.
- The agent-task dispatch in `XRun` commits only while the step is `running` in a live run;
  otherwise the executor throws and the fenced `XFail` writes nothing. Before, a cancel between
  the claim and the dispatch left a running task on a cancelled row.
- `E2`, `H8`, `ER`, `H7R` and `ChildClaim` check the run is not cancelled. A cancel cancels every
  open step in its transaction, so these checks change no state. The other new
  `getRunLineageBlock` checks sit next to a run-status check that already excludes `cancelled`.

#2370 retries a foreach agent-task item cut by a deploy drain, and #2380 records an
`Idempotency-Key` inside the run-creation transaction. Neither reaches a modelled guard: the
model has no foreach node and one trigger. ACTIONS.md is re-pinned to `ace735ed8`.

Re-run with tla2tools 2.19, BFS, `-workers 4` (`-workers 12` for `Probe-child-run.cfg`). Every
config gives the same verdict as on `77039db51`. Configs with F9 off that hold keep their
distinct-state counts. `Probe-replay-unreadable-control.cfg` with F9 off gives 12,899 as before;
with F9 on it gives 13,164, because a dispatch after a cancel now fails the executor.
`src/tests/workflow-tla-races.test.ts` + `src/tests/workflow-sub-workflow.test.ts` +
`src/tests/workflow-cascade-cancel.test.ts`: 68 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 30,307 | 24 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 13,682 | 19 |
| `Cal-bf12ab53.cfg` / control | found / holds | 264 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 3,856 / 2,917 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,253 / 2,438 / 30,476 / 7,566 / 335 / 969 | 22 / 19 / 28 / 29 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,202 | - / 20 |
| `Fix-CX13.cfg` (new) / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 579 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 636,243 | 34 |
| `Probe-input-await.cfg` | CX6 found | 297 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,086 / 13,164 | 18 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 3,965,730 / 187,982 | - / 34 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,440 | 19 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 9,444 / 756 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 4,693 | 35 |

`Probe-child-run.cfg` drops from 4,063,408 (F9 off, rerun) to 3,965,730 distinct states. It has
no cancel, so the drop is the `finalizeOrWait` guard alone: a branch's finalizer no longer moves a
run another branch already failed back to `waiting` or `completed`. It still holds.

## Sync with #2419 and #2433 (`main` @ `68e949daa`)

#2433 fails a `sub-workflow` step with `retryable: false` when its child run was deleted
between the start and the executor's read back. The model has no workflow delete, so the path
is not modelled; ACTIONS.md names it as an `XFail` whose retry budget is already spent, like the
System One guards. #2419 adds a read-only run-tree endpoint and moves the run row mapping into
`workflow-runs.ts`; it adds no write path and changes no guard. The `.tla` and `.cfg` files are
unchanged; ACTIONS.md re-pins the `db.ts`, `workflow-runs.ts` and `sub-workflow.ts` lines.

Re-run with tla2tools 2.19, BFS, `-workers 4` (`-workers 8` for `Probe-child-run.cfg`). Every
config gives the same verdict as on `ace735ed8`, and every config that holds keeps its
distinct-state count. `src/tests/workflow-tla-races.test.ts` +
`src/tests/workflow-sub-workflow.test.ts` + `src/tests/workflow-cascade-cancel.test.ts`:
73 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 35,508 | 25 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 10,380 | 18 |
| `Cal-bf12ab53.cfg` / control | found / holds | 243 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 3,838 / 2,778 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 783 / 2,340 / 27,796 / 7,750 / 371 / 956 | 22 / 19 / 28 / 32 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 842 | - / 20 |
| `Fix-CX13.cfg` / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 470 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 1,082,928 | 34 |
| `Probe-input-await.cfg` | CX6 found | 299 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 983 / 13,164 | 18 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 3,965,730 / 313,453 | - / 34 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,800 | 21 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 9,444 / 693 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 4,756 | 35 |

## Sync with #2441 (`main` @ `1a5ee4796`)

#2441 aborts an executor when its step times out: `startStepDeadline` rejects the race, then
aborts `meta.signal`, so a swarm-script step stops instead of running on after its `XFail`. The
model's `XRun` already runs the executor atomically and treats a timeout as its `fail` outcome,
and the agent-task dispatch it models ignores the signal and stays fenced by F9. #2441 also adds
a detached top-level start (`trigger-workflow` `wait: false`); `walkGraph` takes its own hold
before its first await, so the `IStart` then `Call` order is unchanged. Neither changes a
modelled guard or adds a write path. The `.tla` and `.cfg` files are unchanged; ACTIONS.md
re-pins the `engine.ts` lines, plus the `db.ts` and `workflow-runs.ts` lines shifted by #2452
(a `workflow.run.finished` bus event; `updateWorkflowRun` keeps its `WHERE id = ?`).

Re-run with tla2tools 2026.10.23, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-child-run.cfg`). Every config gives the same verdict as on `68e949daa`, and every config
that holds keeps its distinct-state count. `src/tests/workflow-tla-races.test.ts` +
`src/tests/workflow-sub-workflow.test.ts` + `src/tests/workflow-cascade-cancel.test.ts`:
73 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 28,381 | 25 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 12,754 | 19 |
| `Cal-bf12ab53.cfg` / control | found / holds | 211 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 3,648 / 2,712 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 995 / 2,035 / 27,206 / 6,778 / 379 / 914 | 22 / 19 / 28 / 29 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,165 | - / 20 |
| `Fix-CX13.cfg` / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 647 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 402,925 | 34 |
| `Probe-input-await.cfg` | CX6 found | 337 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,098 / 13,164 | 18 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 3,965,730 / 333,510 | - / 34 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,196 | 18 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 9,444 / 488 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 4,583 | 35 |

## Sync with #2443 (`main` @ `dd3350c35`)

#2443 stamps the starting agent on a run: `createRunWithInitialState` passes
`triggeredByAgentId` to the same run INSERT, and a `sub-workflow` step reads its parent's
workflow creator or that stamp before it starts the child. Both are an extra column on an
existing write and two reads outside any transaction; neither changes a modelled guard, adds a
write path, or reorders `IStart`, `Call` or `ChildStart`. The `.tla` and `.cfg` files are
unchanged; ACTIONS.md re-pins the `engine.ts`, `workflow-runs.ts` and `sub-workflow.ts` lines,
plus the `db.ts` lines shifted by #2443 and #2514 (`updateWorkflowRun` and
`updateWorkflowRunStep` keep their `WHERE id = ?`).

Re-run with tla2tools 2026.10.23, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-child-run.cfg`). Every config gives the same verdict as on `1a5ee4796`, and every config
that holds keeps its distinct-state count. `src/tests/workflow-tla-races.test.ts` +
`src/tests/workflow-sub-workflow.test.ts` + `src/tests/workflow-cascade-cancel.test.ts`:
73 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 22,057 | 25 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 12,068 | 18 |
| `Cal-bf12ab53.cfg` / control | found / holds | 266 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 3,551 / 2,594 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 993 / 2,211 / 25,455 / 7,862 / 266 / 813 | 22 / 20 / 29 / 32 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,018 | - / 20 |
| `Fix-CX13.cfg` / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 610 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 450,625 | 34 |
| `Probe-input-await.cfg` | CX6 found | 349 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,069 / 13,164 | 19 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 3,965,730 / 137,844 | - / 34 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,300 | 19 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 9,444 / 729 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 4,372 | 35 |

## Sync with #2560 and #2572 (`main` @ `0836a6518`)

#2560 only rewords a comment and the script-body interpolation error in `engine.ts`; no
modelled path changes. #2572 rechecks the workflow cooldown inside `createRunWithInitialState`'s
transaction, so the losing one of two concurrent triggers commits a `skipped` run with no step
and returns before the walk. The check reads other runs of the same workflow; the model has one
run and one trigger, so the recheck never fires and `IStart` stays exact. The `.tla` and `.cfg`
files are unchanged; ACTIONS.md re-pins the `engine.ts` lines shifted by #2572 (and fixes the
`XFail` shorthand refs that pointed past `checkpoint.ts` / `db.ts` mentions).

Re-run with tla2tools 2026.10.23, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-child-run.cfg`). Every config gives the same verdict as on `dd3350c35`, and every config
that holds keeps its distinct-state count. `src/tests/workflow-tla-races.test.ts` +
`src/tests/workflow-sub-workflow.test.ts` + `src/tests/workflow-cascade-cancel.test.ts`:
73 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 30,740 | 23 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 10,399 | 18 |
| `Cal-bf12ab53.cfg` / control | found / holds | 272 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,555 / 2,913 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,211 / 2,262 / 32,986 / 6,241 / 327 / 1,060 | 22 / 18 / 29 / 29 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 783 | - / 20 |
| `Fix-CX13.cfg` / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 570 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 470,559 | 34 |
| `Probe-input-await.cfg` | CX6 found | 327 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,033 / 13,164 | 18 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 3,965,730 / 212,117 | - / 34 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,447 | 18 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 9,444 / 461 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 4,585 | 35 |

## Sync with #2571 (`main` @ `dd34ad03b`)

#2571 adds a terminal `skipped` task status. `skipTask` emits `task.skipped`, and the new
`resume.ts` listener routes it like `task.cancelled`: `handleTaskFailure` with
`retryable: false`, so the step fails with retries left. `getStuckWorkflowRuns` now also returns
waiting steps whose task is `skipped`, and the sweep fails them through `H7`, never `H7R`. The
model had no task end that skips the retry policy, so the new `TaskEndNoRetry` constant adds an
`nr` outcome to `TaskFinish` (`E1` -> `EF`, `H6` -> `H7`). It is `FALSE` in every existing config,
so their state spaces are unchanged. `Probe-task-skip.cfg` (current flags, no sweeps) holds;
`Probe-task-skip-sweep.cfg` adds one sweep and finds only the open CX12 (the trace has no `nr`
step). ACTIONS.md re-pins the `recovery.ts`, `resume.ts` and `db.ts` lines.

Re-run with tla2tools 2026.10.23, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-child-run.cfg`). Every config gives the same verdict as on `0836a6518`, and every config
that holds keeps its distinct-state count. `src/tests/workflow-tla-races.test.ts` +
`src/tests/workflow-sub-workflow.test.ts` + `src/tests/workflow-cascade-cancel.test.ts`:
73 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 32,863 | 25 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 13,521 | 19 |
| `Cal-bf12ab53.cfg` / control | found / holds | 281 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,470 / 2,608 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 853 / 2,400 / 27,689 / 6,324 / 336 / 884 | 22 / 20 / 28 / 29 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 693 | - / 20 |
| `Fix-CX13.cfg` / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 646 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 571,071 | 34 |
| `Probe-input-await.cfg` | CX6 found | 312 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,078 / 13,164 | 19 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 3,965,730 / 342,275 | - / 34 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,429 | 18 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 9,444 / 608 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 4,497 | 35 |
| `Probe-task-skip.cfg` (new) | holds | 131,404 | - |
| `Probe-task-skip-sweep.cfg` (new) | CX12 found | 1,583,465 | 34 |

## Sync with #2727 and #2730 (`main` @ `7dc87f455`)

#2727 pins each run to the definition it started with. `createRunWithInitialState` writes the
snapshot (`pinWorkflowDefinition`, an `INSERT OR IGNORE` keyed by content hash) in the same
transaction as the run INSERT, and every resume path (retry poller, heartbeat recovery, task and
child-run events, user retry) reads the graph through `getRunWorkflow` instead of the live row.
The new write touches no run or step state, so `IStart` still covers the commit, and the model's
graph is fixed, so pinning makes that assumption exact rather than changing a guard. #2730 only
validates `WORKFLOW_MAX_ITERATIONS` (the model has no loop node). The `.tla` and `.cfg` files are
unchanged; ACTIONS.md re-pins the `engine.ts` lines shifted by both PRs and the `db.ts` and
`agent-task.ts` lines shifted by #2727 and #2219.

Re-run with tla2tools 2026.10.23, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-child-run.cfg`). Every config gives the same verdict as on `dd34ad03b`, and every config
that holds keeps its distinct-state count. `src/tests/workflow-tla-races.test.ts` +
`src/tests/workflow-sub-workflow.test.ts` + `src/tests/workflow-cascade-cancel.test.ts`:
73 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 24,289 | 23 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 12,887 | 19 |
| `Cal-bf12ab53.cfg` / control | found / holds | 266 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,548 / 2,966 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,052 / 2,260 / 28,789 / 7,164 / 348 / 826 | 22 / 18 / 28 / 29 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 829 | - / 20 |
| `Fix-CX13.cfg` / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 598 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 539,194 | 34 |
| `Probe-input-await.cfg` | CX6 found | 323 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,111 / 13,164 | 19 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 3,965,730 / 235,925 | - / 34 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,367 | 18 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 9,444 / 845 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 4,718 | 35 |
| `Probe-task-skip.cfg` | holds | 131,404 | - |
| `Probe-task-skip-sweep.cfg` | CX12 found | 793,008 | 34 |

## Sync with #2892 (`main` @ `c8c9bfdf1`)

#2892 adds one write to the `scheduleTaskStepRetry` claim transaction: after the task is detached
and the retry is checkpointed, a task that failed with `superseded_workflow_task` moves
`failed -> superseded` (`markWorkflowStepTaskSuperseded`, guarded on that status and reason, no
bus event). `RetryRow` in `H7R` and `ER` already sets the row's `task` to `none`, so the detached
task leaves the model and its status feeds no guard. The claim guards are unchanged, so the `.tla`
and `.cfg` files are unchanged; ACTIONS.md notes the write and re-pins the `task-step-routing.ts`
lines shifted by the PR.

Re-run with tla2tools 2026.11.06, BFS, `-workers 4 -deadlock` (`-workers 12` for
`Probe-child-run.cfg`). Every config gives the same verdict as on `7dc87f455`, and every config
that holds keeps its distinct-state count. `src/tests/workflow-tla-races.test.ts` +
`src/tests/workflow-sub-workflow.test.ts` + `src/tests/workflow-cascade-cancel.test.ts` +
`src/tests/workflow-agent-task-retry.test.ts` (the #2892 regression): 85 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 29,754 | 24 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 12,047 | 19 |
| `Cal-bf12ab53.cfg` / control | found / holds | 286 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,214 / 2,946 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,113 / 2,119 / 27,595 / 7,796 / 348 / 782 | 22 / 18 / 28 / 32 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 765 | - / 20 |
| `Fix-CX13.cfg` / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 645 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 1,050,158 | 34 |
| `Probe-input-await.cfg` | CX6 found | 327 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,039 / 13,164 | 20 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 3,965,730 / 146,539 | - / 34 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,342 | 19 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 9,444 / 938 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 4,668 | 35 |
| `Probe-task-skip.cfg` | holds | 131,404 | - |
| `Probe-task-skip-sweep.cfg` | CX12 found | 1,859,598 | 34 |

## Sync with #2928 and #2932 (`main` @ `b3ba784f4`)

#2932 adds one write to the `completeTaskStepAndResolveSuccessors` claim transaction: when the
call carries a `failureReason`, the step's task moves `failed -> superseded` if it failed with
`superseded_workflow_task` (`markWorkflowStepTaskSuperseded`, the guarded `UPDATE` #2892 added, no
bus event), once the step is claimed and the run has not failed. Only the `onNodeFailure:
"continue"` branch of `handleTaskFailureUnguarded`, the sweep's matching absorb path and a
collect-outcomes foreach pass a `failureReason`. The model's failure path is fail-fast (`EF`,
`H7`), so it never takes that call. The transaction is the claim `E2` and `H8` already model: its
guards (step `waiting`, the `ownerTaskId` fence, `TreeLive`) and its step and run writes are
unchanged, and the new write only changes the status of the task on the row that transaction
completes, which no modelled guard reads. #2928 changes the wait bus listener cleanup
(`processBusEvent`), process-local bookkeeping of the unmodelled wait node kind with no run or
step write. The `.tla` and `.cfg` files are unchanged; ACTIONS.md notes both and re-pins the
`task-step-routing.ts` lines shifted by #2932.

Re-run with tla2tools 2026.11.06, BFS, `-workers 4 -deadlock` (`-workers 12` for
`Probe-child-run.cfg`). Every config gives the same verdict as on `c8c9bfdf1`, and every config
that holds keeps its distinct-state count. `src/tests/workflow-tla-races.test.ts` +
`src/tests/workflow-sub-workflow.test.ts` + `src/tests/workflow-cascade-cancel.test.ts` +
`src/tests/workflow-agent-task-retry.test.ts` (now with the #2932 regressions): 88 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 37,277 | 24 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 14,710 | 18 |
| `Cal-bf12ab53.cfg` / control | found / holds | 244 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,549 / 2,935 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,189 / 1,998 / 33,636 / 7,178 / 250 / 882 | 22 / 19 / 29 / 29 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,094 | - / 20 |
| `Fix-CX13.cfg` / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 564 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 573,104 | 34 |
| `Probe-input-await.cfg` | CX6 found | 266 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,106 / 13,164 | 20 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 3,965,730 / 289,235 | - / 34 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,441 | 20 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 9,444 / 586 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 4,502 | 35 |
| `Probe-task-skip.cfg` | holds | 131,404 | - |
| `Probe-task-skip-sweep.cfg` | CX12 found | 828,465 | 34 |

## Sync with #2955, #2957, #2963, #2966 and #2974 (`main` @ `1de54cf08`)

#2957 and #2966 change the walker: a `waiting` outcome no longer ends the walk. It pauses only
that branch, the walk routes its siblings' successors, and it ends in its finalizer. New fix flag
F10 `FixParkSiblings` drops the `hasW` stop from `WBatchEnd`. In the model's graph the join `M`
already waits on a parked branch (F6 `Awaited`), so F10 adds interleavings (a walk now reaches
`WFinal` after a park, and a sibling's event can make `M` ready inside the same walk) and no new
dropped successor.

#2966 and #2974 add a process-local hold on the run (`successor-routing.ts`): a claim that
completes a step with successors takes it inside its transaction and hands it to the walk it
starts, every other walk takes one at entry, and a walk releases it just before its finalizer.
Every run finalizer (`WFinal`, `finalizeOrWait`, `completeIfSettled`, `completeRunIfSettled`)
leaves a held run to the holder. New fix flag F11 `FixSuccessorDebt` models it as a per-thread
`dh` set by `Call` and cleared on the way to `WFinal` or `WRet`, and adds `~Owed` to `WFinal`,
`FinalizeOrWait` (`EFin`, `H13`), `H4` and `P9`. The model fuses each claim with its `walkGraph`
call, so the claim's hold and the walk's hold are the same flag.

New invariant `CompletedRunRouted`: a completed run has a row for every node one of whose
predecessors' latest row completed. New `Probe-successor-debt.cfg` (both flags on, two async
branches joining on `M`, no sweeps) holds; `Probe-successor-debt-control.cfg` (F11 off) finds it.

### CX16 (closed by #2966): a finalizer completes the run while another walk still owes a successor

The initial walk executes `T`, then dispatches `A`, which parks (`XCkWait`), with `B` still in the
same batch and no row yet. `A`'s task completes; its event claims `A` (`E2`) and walks `{M}`.
That walk's seed filter holds `M` (`B` was routed to and has no row), so it goes straight to its
finalizer: no row is running or waiting, `A` completed, and the run commits `completed`. The
initial walk's `XDedup` for `B` then halts on the completed run, so `B` and `M` never execute.
This is #2966's fourth repro shape. With F11 the initial walk still holds the run, so the event
walk's finalizer leaves it, and the initial walk finalizes after `B` and `M`. F11 off: found at 347 distinct
states (trace 18).

Not modelled: #2963 (the retry poller's stop, process lifecycle only), the context merge
`adoptStoredContext` (no run context in the model), #2974's foreach drive hold (no foreach node)
and its release on an outer rollback (the model's transactions always commit). #2955 changes
test timing only.

Re-run with tla2tools 2026.11.06, BFS, `-workers 4 -deadlock` (`-workers 12` for
`Probe-child-run.cfg`). Every config gives the same verdict as on `b3ba784f4`. Configs with F10
and F11 off that hold keep their distinct-state counts; violation counts and trace lengths vary
with worker scheduling. Configs that model current `main` grow with the new interleavings.
`src/tests/workflow-tla-races.test.ts` + `src/tests/workflow-sub-workflow.test.ts` +
`src/tests/workflow-cascade-cancel.test.ts` + `src/tests/workflow-agent-task-retry.test.ts`: 88
pass / 0 fail / 0 `test.failing`; with #2966's `workflow-finalization-races.test.ts` and #2957's
`workflow-parallel-park.test.ts`: 105 pass / 0 fail.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 24,162 | 23 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 12,757 | 19 |
| `Cal-bf12ab53.cfg` / control | found / holds | 280 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,550 / 2,985 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,175 / 2,197 / 28,725 / 7,127 / 325 / 993 | 22 / 18 / 28 / 29 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,014 | - / 20 |
| `Fix-CX13.cfg` / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 495 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 1,227,535 | 35 |
| `Probe-input-await.cfg` | CX6 found | 360 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,140 / 17,562 | 19 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 7,825,516 / 489,558 | - / 35 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,269 | 18 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 10,704 / 622 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 7,784 | 36 |
| `Probe-task-skip.cfg` | holds | 199,408 | - |
| `Probe-task-skip-sweep.cfg` | CX12 found | 1,408,845 | 35 |
| `Probe-successor-debt.cfg` / control (new) | holds / CX16 found | 498,792 / 347 | - / 18 |

## Sync with #2999 and #3019 (`main` @ `1f28a0c91`)

#3019 closes the CX8 shape where the join fires before the retry is claimed. `awaitedNodeIds`
now returns a node whose latest row is pending its retry, and the walk's batch gate does not count
such a node as completed, although that walk added it to `completedNodeIds` at `XFail`. New fix
flag F12 `FixJoinRetryPending` models both reads (`LatestRetry` in `Awaited`, removed from the
gate's completed set in `WBatchEnd`). It is on in every config that has F11 on, plus
`Probe-successor-debt-control.cfg`. New action property `JoinWaitsForRetry` (Inv3e): the join row
is not created while a branch's latest row is pending its retry.

- `Probe-join-retry-control.cfg` (F12 off, no sweep, no user retry) finds it: `… XCkOk (B) → XFail (A retry pending) → WBatchEnd → WPick → XDedup (M)`, the trace of #3019's repro test. 1,842 distinct states, trace 19.
- `Probe-join-retry.cfg` (F12 on, no sweep, no user retry): holds, 3,026,421 distinct states.
- With a recovery sweep (CX18) or a user retry (CX17), F12 is not enough; both are older gaps that the new property exposes.
- CX8 stays open on `Workflows.cfg` (`JoinWaitsForBranches`). Once the poller claims the row
  (`P4`, `running`), the row is no longer retry-pending and the branch is still in the walk's
  `completedNodeIds`, so the gate counts it as completed and the join runs without its output.
  #3019's test covers only the window before the poller claims the row.

### CX17 (pre-existing, found during this sync): a user retry runs the join in the same batch as the branch it re-runs

`A` completes. `B` fails in the walk with a retry pending, the poller retries it, and the retry
fails again, failing the run. The user retries. `U2` resets `B`'s failed row to `pending`, and
`retryFailedRun` walks every node with no completed row, `B` and `M`. The seed filter does not
await `B`: its latest row is the reset `pending` row, which is neither live nor retry-pending,
and `B` has no active edge to `M`. So `M` starts in the same batch as the new `B` row. If `B`
fails again with a retry pending, `M` runs anyway.

- Property: `JoinWaitsForRetry`. `Probe-join-retry-user.cfg` (F12 on, user retry on), 1,147,687 distinct states, trace 31.
- Trace: `… XFail (B retry pending) → WPick → XDedup (A) → XRun → P1 → P2 → XCkOk (A) → P3 → P4 → P5 → P7 (run failed) → U1 → U2 (B pending, run running) → WStart (B, M) → WPick → XDedup (B) → XRun → XFail (B retry pending) → WPick → XDedup (M)`
- Not introduced by #3019. With `B` still executing at `M`'s dedup, the same root breaks
  `JoinWaitsForBranches`. Not fixed here: this PR changes the spec only.
- Closed by #4169 (F15): `awaitedNodeIds` counts the reset `pending` row, so the retry walk's seed filter holds `M` (see "Sync with #4169").

### CX18 (pre-existing, found during this sync): a recovery walk re-runs a branch that failed for good, and the join fires on a stale gate

Both branches fail in the initial walk with a retry pending, and the walk leaves the run
`running`. The poller claims `B`; a heartbeat sweep reads the run (`H1`, `H2`) while `B` runs, so
`findReadyNodes` returns `B` (not completed, not retry-pending). The poller's retry of `B` fails
for good and fails the run, and releases its hold; the sweep's `H3` then finds no live walk. The
poller claims `A` (reviving the run), `A` succeeds, and its walk (`P6`) reaches `M`: its seed
filter sees `A` completed and `B` failed for good, so `M` may join. Before that walk dedups `M`,
the recovery walk inserts a new `B` row and fails it with a retry pending. `M` runs while `B` is
pending its retry.

- Property: `JoinWaitsForRetry`. `Probe-join-retry-sweep.cfg` (F12 on, one sweep), 27,415,837 distinct states, trace 42.
- Trace: `… XFail (A) → XFail (B) → WBatchEnd → P1 → WFinal (run running) → WRet → P2 → H1 → P3 → P4 (B running) → P5 → H2 (B ready) → P7 (B failed, run failed) → PRel → H3 → P2 → P3 → P4 (A running, run running) → P5 → P6 (A completed) → WStart (poller walk, M) → WStart (recovery walk, B) → WPick → WPick → XDedup (new B) → XRun → XFail (B retry pending) → XDedup (M)`
- Two older roots meet: the sweep's ready set is read outside any transaction and is stale by
  `H3` (CX5's shape, for a row that failed for good after the read), and the join gate is read
  outside the dedup transaction (root cause 2). Not introduced by #3019.
- Since #4169 the poller no longer revives the run; TLC finds the same shape with the revive coming from `E2` instead (depth 51, see "Sync with #4169").

#2999 adds one write path: a retried attempt whose output fails `node.outputSchema` now fails
the step through the fenced `checkpointStepFailure` with no retry policy, before step validation
and the checkpoint. That is `P5` picking `fail`, then `P7` with the retry budget spent (exact
with `MaxRetries = 1`; ACTIONS.md, `P7`). The `engine.ts` side of #2999 moves the existing
output check into `validateOutputSchema`, with no change in behavior. ACTIONS.md re-pins every
`engine.ts` and `retry-poller.ts` line against `1f28a0c91`; many were already stale before
these PRs.

Re-run with tla2tools 2026.11.06, BFS, `-workers 4 -deadlock` (`-workers 12` for
`Probe-child-run.cfg`, `-workers 12` for `Probe-join-retry.cfg`, `-workers 8` for `Probe-join-retry-sweep.cfg`). Every config gives the same verdict as on `1de54cf08`. Configs with F12 off keep their
distinct-state counts where they hold; the configs with F12 on that hold shrink or stay the same,
because a held join prunes interleavings. `src/tests/workflow-tla-races.test.ts` (now with
#3019's CX8 repro) + `workflow-sub-workflow` + `workflow-cascade-cancel` + `workflow-agent-task-retry`
+ `workflow-finalization-races` + `workflow-parallel-park` + `workflow-retry-v2` (with #2999's
regressions): 121 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8, poller already running `A`) | 36,026 | 24 |
| `Long.cfg` | `AtMostOneExecuting` violated (crash trace) | 9,962 | 18 |
| `Cal-bf12ab53.cfg` / control | found / holds | 254 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,064 / 2,956 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,124 / 2,375 / 32,539 / 7,700 / 324 / 988 | 22 / 19 / 29 / 29 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,151 | - / 20 |
| `Fix-CX13.cfg` / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 501 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 1,275,527 | 35 |
| `Probe-input-await.cfg` | CX6 found | 290 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,217 / 17,562 | 19 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 7,825,516 / 375,088 | - / 35 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,266 | 19 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 10,704 / 693 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 7,124 | 36 |
| `Probe-task-skip.cfg` | holds | 199,408 | - |
| `Probe-task-skip-sweep.cfg` | CX12 found | 1,487,144 | 35 |
| `Probe-successor-debt.cfg` / control | holds / CX16 found | 335,672 / 580 | - / 18 |
| `Probe-join-retry.cfg` / control (new) | holds / found | 3,026,421 / 1,842 | - / 19 |
| `Probe-join-retry-user.cfg` (new) | CX17 found | 1,147,687 | 31 |
| `Probe-join-retry-sweep.cfg` (new) | CX18 found | 27,415,837 | 42 |

## Sync with #3215 (`main` @ `cf2c8422e`)

#3215 changes one guard: `executeStep`'s claim now re-claims an orphaned `running` `agent-task`
row (latest row, not in `executingSteps`) the way it already re-claimed a `sub-workflow` row
(`engine.ts:913-928`). The executor finds the task the attempt already inserted
(`getTaskByWorkflowRunStepId`) and parks on it instead of a recovery walk inserting a second row
and a second task. The spec models this as F13 `FixTaskReclaim`: the `XDedup` re-claim for
agent-task branches, `TaskStart` / `XTaskIns` in `XChild`, and the same bound-task read in the
poller's dispatch (`P5`, then `P5i`). The read and the insert are separate awaits, so a row can
get a second task (`dup`, counted twice by `AtMostOneExecuting`). F13 is `TRUE` in every config
with F8 on. New `Probe-task-crash.cfg` (holds) and `Probe-task-crash-control.cfg` (F13 off, finds
the pre-#3215 second task) are the agent-task copies of `Probe-child-run-crash*.cfg`.

- The `Long.cfg` crash trace (`AtMostOneExecuting`, open since the first run, "A fourth trace
  needs a crash" above) is closed. `Long.cfg` now finds CX8, as `Workflows.cfg` does.
- CX12 stays open. `Probe-task-retry.cfg` and `Probe-task-skip-sweep.cfg` still find it in its
  original shape: the recovery walk inserts a new row while the poller retries the old one.
  `Probe-child-run-control.cfg` (agent-task branches) finds a new shape #3215 makes reachable. A
  recovery walk that passed `H3` before the poller's `P4` re-claims the row the poller is retrying
  (the poller does not add to `executingSteps`). Both executor calls read no bound task, and both
  insert one: two tasks on one row, since `agent_tasks.workflowRunStepId` has no unique index.
  Trace: `… ER → P1 → P2 → P3 → P4 → P5 → WPick → XDedup (re-claim) → XChild → P5i → XTaskIns`.
  Same root as CX12 (the sweep's walk is not fenced against the poller). No repro test yet.

Re-run with tla2tools 2026.11.06, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-join-retry-sweep.cfg`). Configs with F13 off (calibration, `Fix-*`, `Ctl-*`,
`Probe-cancel-finalize`, `Probe-input-await`, `Probe-child-run-crash-control`) keep their verdicts,
and the ones that hold keep their distinct-state counts. `ChildRunResume` configs where F13 has no
effect keep theirs too (`Probe-child-run.cfg` 7,825,516). Configs with F13 on that hold grow
slightly, from the split poller dispatch. `src/tests/workflow-tla-races.test.ts` +
`workflow-sub-workflow` + `workflow-cascade-cancel` + `workflow-agent-task-retry` +
`workflow-finalization-races` + `workflow-parallel-park` + `workflow-retry-v2`: 121 pass / 0 fail /
0 `test.failing`. #3215's e2e scenario `workflow-agent-task-crash-window` passes.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 31,118 | 25 |
| `Long.cfg` | `JoinWaitsForBranches` violated (CX8; the crash trace is closed by F13) | 2,497,888 | 27 |
| `Cal-bf12ab53.cfg` / control | found / holds | 283 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,553 / 2,929 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 | - |
| `Ctl-CX2` .. `Ctl-CX7` | all find their CX | 1,243 / 2,249 / 30,427 / 7,170 / 311 / 872 | 22 / 19 / 29 / 29 / 12 / 27 |
| `Fix-CX11` / `Ctl-CX11` | holds / found | 78,384 / 1,046 | - / 20 |
| `Fix-CX13.cfg` / `Probe-cancel-finalize.cfg` | holds / CX13 found | 3,937 / 627 | - / 17 |
| `Probe-task-retry.cfg` | CX12 found | 1,757,674 | 38 |
| `Probe-input-await.cfg` | CX6 found | 315 | 12 |
| `Probe-replay-unreadable.cfg` / control | CX14 found / holds | 1,261 / 17,396 | 19 / - |
| `Probe-child-run.cfg` / control | holds / CX12 found (two tasks on one row) | 7,825,516 / 796,311 | - / 39 |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,264 | 18 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 10,704 / 531 | - / 18 |
| `Probe-task-crash.cfg` / control (new) | holds / #3215 bug found | 4,584 / 471 | - / 18 |
| `Probe-orphan-sweep.cfg` | CX15 found | 7,795 | 36 |
| `Probe-task-skip.cfg` | holds | 202,234 | - |
| `Probe-task-skip-sweep.cfg` | CX12 found | 2,497,876 | 38 |
| `Probe-successor-debt.cfg` / control | holds / CX16 found | 337,096 / 425 | - / 18 |
| `Probe-join-retry.cfg` / control | holds / found | 3,014,429 / 1,509 | - / 19 |
| `Probe-join-retry-user.cfg` | CX17 found | 1,120,354 | 33 |
| `Probe-join-retry-sweep.cfg` | CX18 found | 16,592,523 | 42 |

## Sync with #3258 and #3303 (`main` @ `975280ca9`)

Neither PR changes a modelled guard, ordering or write path, so the `.tla` and `.cfg` files are
unchanged. #3258 only rewrites retry-validation tests. #3303 adds a `statusKind` column to every
task terminal write; the workflow cancel paths (`cancelWorkflowRunRows`, `cancelWorkflowRunStep`)
pass `statusKind: "workflow"` to `cancelTask`, whose `WHERE` is unchanged, and no modelled guard
reads the column. Its three added lines in `cancelWorkflowRunRows` shift every later `resume.ts`
line, so ACTIONS.md re-pins the `Cancel`, sub-workflow and wait-listener rows.

Every config keeps its verdict and distinct-state count from the #3215 table above (tla2tools
2026.11.06, BFS, `-workers 4 -deadlock`, `-workers 8` for `Probe-join-retry-sweep.cfg`).
`src/tests/workflow-tla-races.test.ts` + `workflow-sub-workflow` + `workflow-cascade-cancel` +
`workflow-agent-task-retry` + `workflow-finalization-races` + `workflow-parallel-park` +
`workflow-retry-v2`: 121 pass / 0 fail / 0 `test.failing`.

## Sync with #3349 (`main` @ `50c105563`)

#3349 moves the step watchdog into `runWithNodeDeadline` (`node-timeout.ts:55-69`) and calls it
from `runClaimedStep`, the foreach item driver and the retry poller. The poller's `P5` now gets
the same deadline as `XRun`: on expiry the race rejects into the poller's catch and takes the
fenced `P7`. The model's `P5` already picks `fail` nondeterministically, and an attempt that hangs
is a `P5` that never fires, so no guard, ordering or write path changes and the `.tla` and `.cfg`
files are unchanged. Before #3349 a hung retry held the run (`P4`'s hold) until its executor
returned; the model never forced `P5` to fire, so that liveness gap was not checked either way.
ACTIONS.md re-pins the `XRun` and `P5` rows and every `engine.ts` line after the old race (-5) and
`retry-poller.ts` line after its imports (+1).

Every config keeps its verdict and distinct-state count from the #3215 table above (tla2tools
2026.11.06, BFS, `-workers 4 -deadlock`, `-workers 8` for `Probe-join-retry-sweep.cfg`).
`src/tests/workflow-tla-races.test.ts` + `workflow-sub-workflow` + `workflow-cascade-cancel` +
`workflow-agent-task-retry` + `workflow-finalization-races` + `workflow-parallel-park` +
`workflow-retry-v2`: 121 pass / 0 fail / 0 `test.failing`. #3349's e2e scenario
`workflow-retry-deadline` passes.

## Sync with #3476 (`main` @ `34c2c1b7d`)

#3476 widens the executable-source interpolation guard from `script` bodies to `code-match` code
and string `wait` filters (`EXECUTABLE_SOURCE_FIELDS`). A disallowed or unresolved token still
fails the step with no retry policy before `executor.run`, through the same fenced
`checkpointStepFailure` in `runClaimedStep`, the foreach item driver and the retry poller; only the
error text now names the node type's field. The model does not distinguish node types, so the
existing `XFail` / `P7` with a spent budget already covers every such node, and the `.tla` and
`.cfg` files are unchanged. ACTIONS.md notes the guard on the `XFail` row and re-pins the
`runClaimedStep` lines (`engine.ts:1020-1272`), which were one line short since the #3349 sync.

Every config keeps its verdict and distinct-state count from the #3215 table above (tla2tools
2026.11.06, BFS, `-workers 4 -deadlock`, `-workers 8` for `Probe-join-retry-sweep.cfg`).
`src/tests/workflow-tla-races.test.ts` + `workflow-sub-workflow` + `workflow-cascade-cancel` +
`workflow-agent-task-retry` + `workflow-finalization-races` + `workflow-parallel-park` +
`workflow-retry-v2`: 121 pass / 0 fail / 0 `test.failing`. #3476's e2e scenario
`workflow-executable-config-sources` passes.

## Sync with #3485, #3494 and #3562 (`main` @ `514621abb`)

#3494 decides a run's principal from the pinned definition inside the run-creation transaction and
stores it as one more column of the same INSERT, so `IStart` is unchanged. The `swarm-script` and
`sub-workflow` executors now refuse with a failed result, before any side effect, when that
principal is refused (a creator-owned workflow last edited by another non-lead agent). For
`sub-workflow` the refusal sits next to the existing pre-start refusals (depth, recursion, a missing
or disabled child workflow), after the read of the attempt's child and before the child start. The
model had no such branch: `ChildStart` with no child always started one. It now may also go to the
fenced `XFail` when `"fail"` is in `BranchOutcomes`. That is redundant on a first call (`XRun` / `P5`
already pick `fail`) and new on a re-claimed row (`XChild`) whose first call crashed before the
refusal. `Probe-child-run-refusal.cfg` (new) is `Probe-child-run-crash.cfg` with
`BranchOutcomes = {"async", "fail"}` and holds. Only `Probe-child-run-unreadable.cfg` has both
`ChildRunResume` and `"fail"`; it keeps its CX14 verdict.

#3485 makes the approval resume route on the stored request bound to the step instead of the event
payload; approval steps are a node kind the model does not have, so no action changes.

#3562 adds Postgres as a second storage engine. No modelled guard, ordering or write path changes.
Every guarded statement the model encodes (the step fence, the waiting park, the retry claim and
drop, the due-retry scan with its run-status filter, the stuck-run and settled-child scans, the
lineage walk, the attempt check of a child-run insert) moved verbatim into the shared workflows
repository (`packages/storage/src/repositories/workflows.ts`), with dialect copies of the scans that
read `rowid`; some list queries gained an explicit insertion-order `ORDER BY`, which no guard reads.
Every transaction now goes through `getStorage().transaction`. On SQLite it is the same FIFO-locked
`BEGIN IMMEDIATE` client, moved to `packages/storage-sqlite`. A callback may now run more than once
(a Postgres serialization retry, the test-only `--tx-replay`), and the process-local marks a claim
sets inside it (`executingSteps`, the successor hold) are given back on each rolled-back attempt
(`onAttemptRollback`), so a committed attempt is still one atomic action and a rolled-back one
leaves no state. The model checks the SQLite engine. On Postgres the database serializes the row
writes, but the process-local reads inside a transaction (`hasOwedSuccessors`, `executingSteps`)
are not part of that serialization; the model assumes them atomic with the transaction, as on
SQLite.

ACTIONS.md notes all three, re-pins every `src/workflows` line on `main`, and points the moved SQL
at the repositories.

Re-run with tla2tools 2026.11.19, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-join-retry-sweep.cfg`). Every config keeps its verdict, and every config that holds keeps
its distinct-state count (distinct states at a violation vary with worker scheduling).
`src/tests/workflow-tla-races.test.ts` + `workflow-sub-workflow` + `workflow-cascade-cancel` +
`workflow-agent-task-retry` + `workflow-finalization-races` + `workflow-parallel-park` +
`workflow-retry-v2` + `workflow-hitl-routing` + `workflow-replay` + `workflow-definition-pinning`:
168 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX8) | 30,581 | 23 |
| `Long.cfg` | `JoinWaitsForBranches` violated (CX8) | 2,234,071 | 27 |
| `Fix-CX1` .. `Fix-CX7`, `Fix-CX11`, `Fix-CX13` | all hold | unchanged | - |
| `Ctl-*`, calibration | same verdicts | - | - |
| `Probe-child-run.cfg` / control | holds / CX12 found | 7,825,516 / 1,085,531 | - / 39 |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug found | 10,704 / 547 | - / 18 |
| `Probe-child-run-refusal.cfg` (new) | holds | 16,395 | - |
| `Probe-child-run-unreadable.cfg` | CX14 found | 1,497 | 19 |
| `Probe-orphan-sweep.cfg` | CX15 found | 7,186 | 36 |
| `Probe-join-retry-sweep.cfg` | CX18 found | 17,844,527 | 42 |
| other `Probe-*` | same verdicts; the holding ones keep their counts | - | - |

## Sync with #3679 (`main` @ `680ee6320`)

#3679 memoizes `getTaskById` and `getAgentById` per HTTP request. The memo is skipped inside a
transaction, and every write to `agent_tasks` or `agents` bumps a process-wide epoch that
invalidates it, so the reads the model encodes (the claim-time task binding check in
`task-step-routing.ts`, which runs inside the claim transaction, and the scans that read SQL
directly) see the same rows as before. The SQLite client gains `onCommit` hooks that run
synchronously after COMMIT; their only caller bumps that epoch, so a committed attempt is still one
atomic action. No guard, ordering or write path changes, and the `.tla` and `.cfg` files are
unchanged. ACTIONS.md re-pins `runTransactionAttempt` (`client.ts:417`, +12) and notes the hook.

Every config keeps its verdict and distinct-state count from the #3485 / #3494 / #3562 table above
(tla2tools 2026.11.19, BFS, `-workers 4 -deadlock`, `-workers 8` for
`Probe-join-retry-sweep.cfg`). The same ten test files: 168 pass / 0 fail / 0 `test.failing`.

## Sync with #3690, #3705, #3715, #3725, #3727, #3729 and #3732 (`main` @ `0f0276701`)

None of these PRs changes a modelled guard, ordering or write path, so the `.tla` and `.cfg` files
are unchanged. The `src/be/db.ts` edits are outside the workflow functions the model encodes:
cheaper Postgres reads for retention, budgets, mentions and connections (#3690), constant-statement
inbox counts (#3705), steering-message attachments (#3715), multi-row session-log inserts (#3725),
a Slack message epoch in the request memo (#3727) and batched per-agent reads (#3729). #3732 adds
a read-only `pendingApprovalStats` count over `approval_requests`, a node kind the model does not
have. ACTIONS.md re-pins every `db.ts` line (-16 around `getStepExecutionBlock`, -40 for the
workflow helpers) and every `storage/workflows.ts` line (+7); the cited code is byte-identical.

Every config keeps its verdict and distinct-state count from the #3485 / #3494 / #3562 table above
(tla2tools 2026.11.19, BFS, `-workers 4 -deadlock`, `-workers 8` for
`Probe-join-retry-sweep.cfg`). The same ten test files: 168 pass / 0 fail / 0 `test.failing`.

## Sync with #3809 (`main` @ `e9745fcaf`)

#3809 makes the two Slack activation helpers in `src/be/db.ts` read before they insert, and keys
the process storage on a SQLite handle generation so repository read caches drop when the database
reopens. Neither touches a workflow guard, ordering or write path, so the `.tla` and `.cfg` files
are unchanged. ACTIONS.md re-pins every `db.ts` line: +7 from #3809, plus +2 the last re-pin
missed on the workflow helpers; `getStepExecutionBlock` now points at its guard (`:2374-2376`).

Every config keeps its verdict and distinct-state count from the #3485 / #3494 / #3562 table above
(tla2tools 2026.11.19, BFS, `-workers 4 -deadlock`, `-workers 8` for
`Probe-join-retry-sweep.cfg`). The same ten test files: 168 pass / 0 fail / 0 `test.failing`.

## Sync with #3818, #3820 and #3844 (`main` @ `56e08f16d`)

The three PRs edit `src/be/db.ts` outside the workflow functions the model encodes: custom RBAC
roles and a configurable default role in the swarm-config upsert and the user reads (#3818),
agent-token active-session writes scoped to the caller in SQL (#3820), and `AGENT_SWARM_API_KEY`
reserved like `API_KEY` in the config reads (#3844). None touches a workflow guard, ordering or
write path, so the `.tla` and `.cfg` files are unchanged. ACTIONS.md re-pins every `db.ts` line:
+5 for `getStepExecutionBlock` (imports), +25 for the workflow helpers; the cited code is
byte-identical.

Every config keeps its verdict and distinct-state count from the #3485 / #3494 / #3562 table above
(tla2tools 2026.11.19, BFS, `-workers 4 -deadlock`, `-workers 8` for
`Probe-join-retry-sweep.cfg`). The same ten test files: 168 pass / 0 fail / 0 `test.failing`.

## Sync with #3659, #3843, #3851 and #3857 (`main` @ `22357a328`)

#3851 adds one write path. When a checkpoint write throws after the claim (Postgres `jsonb`
refused a lone UTF-16 surrogate in a node's output), its transaction rolls back and the row used
to stay `running` with no owner; recovery then ran the node again in a new row every sweep.
`executeStep`'s catch now settles the claimed row with a fenced `checkpointStepFailure` and no
retry policy, the exhausted `XFail` write (step and run `failed` in one transaction, or nothing
when the fence no longer holds). The model gains `XCkThrow`, enabled by the environment constant
`CheckpointThrows` at `xCkOk` and `xCkWait`, and F14 `FixThrowSettles` (the settle; off is the
code before #3851). Both are `FALSE` in every existing config, which keep their verdicts and
state spaces. #3851's other change, a `jsonb`-safe display copy of the run context, touches no
modelled state.

#3857 passes an executor's missing port through to successor lookup on a retry and on a memoized
completed node; the model has no ports and routes every successor already. #3659 lists a
cancelled tree's pending approvals inside the cancel transaction for a telemetry rollup, and #3843
adds a read of pending approvers; approvals are not modelled. ACTIONS.md re-pins every
`src/workflows` line in the four touched files, `db.ts` and `storage/workflows.ts`.

### CX19 (opened by #3851): a settled throw leaves a dispatched task running, and a revived run dispatches a second one

`A` and `B` are agent tasks (leaves). `A` parks. `B`'s executor dispatches its task, then the
park write (`checkpointStepWaiting`) throws. Meanwhile `A`'s task completed and its event read
the run as `waiting`. The catch fails `B`'s row and the run; `B`'s task keeps running. `A`'s claim
(`E2`) re-checks only the step and the cancelled lineage, so it completes `A` and sets the failed
run back to `running`. A heartbeat sweep re-walks the run; `B`'s latest row is `failed` with no
retry pending, so the walk inserts a new row and dispatches a second task while the first still
runs. Before #3851 the row stayed `running`, F13 re-claimed it and parked on the task it already
had.

- Invariant: `AtMostOneExecuting` (Inv2). `Probe-checkpoint-throw-sweep.cfg`, 188,706 distinct states, 28-state trace.
- Trace: `… XCkOk (T) → WBatchEnd → WPick → XDedup (A) → XRun → TaskFinish (A ok) → XCkWait (A waiting) → WPick → XDedup (B) → XRun (B task dispatched) → E1 (A, run waiting) → XCkThrow (B failed, run failed) → WBatchEnd → WRet → E2 (A completed, run running) → H1 → H2 → H3 → WStart → WPick → XDedup (new B) → XRun (second B task)`
- With F14 off (`Probe-checkpoint-throw-sweep-control.cfg`) the shortest `AtMostOneExecuting`
  trace is CX12 at depth 38, so BFS shows the depth-28 trace needs F14. The control instead
  finds the bug #3851 fixes: `CompletedRunQuiescent` at depth 29 (`T`'s checkpoint throws, the
  sweep runs `T` in a new row, and the run completes over the stale `running` row). With F14 on,
  no `CompletedRunQuiescent` trace exists up to depth 38 (checked with that invariant alone; TLC
  then stops on CX12 as `ExecutesOnce`).
- `Probe-checkpoint-throw.cfg` (join graph, no sweeps, user cancel) holds with F14 on: 1,569,285
  distinct states, including `TerminalNeverFails` (the fenced settle never fails a cancelled run).

Re-run with tla2tools 2026.11.19, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-join-retry-sweep.cfg`). Every existing config keeps its verdict, and every config that
holds keeps its distinct-state count from the #3485 / #3494 / #3562 table above. The same ten test
files: 168 pass / 0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Probe-checkpoint-throw.cfg` (new) | holds | 1,569,285 | - |
| `Probe-checkpoint-throw-sweep.cfg` (new) | CX19 found (`AtMostOneExecuting`) | 188,706 | 28 |
| `Probe-checkpoint-throw-sweep-control.cfg` (new, F14 off) | `CompletedRunQuiescent` violated (pre-#3851 stale `running` row) | 224,846 | 29 |

## Sync with #3895 (`main` @ `410ba2c82`)

#3895 passes a retried node's input aliases to its executor and its step validator
(`executionCtx` in the retry poller), as the first attempt in `executeStep` already did; only the
run context is checkpointed. The model has no run context and no aliases, so no guard, ordering
or write path changes and the `.tla` and `.cfg` files are unchanged. ACTIONS.md re-pins every
`retry-poller.ts` line after the three added lines (+3) and the `P5Unreadable` catch lines, which
were three lines short.

Every config keeps its verdict, and every config that holds keeps its distinct-state count, from
the #3659 / #3843 / #3851 / #3857 run (tla2tools 2026.11.19, BFS, `-workers 4 -deadlock`,
`-workers 8` for `Probe-join-retry-sweep.cfg`; the `.tla`, `.cfg` and jar hashes are unchanged,
so every verdict comes from the cache). The same ten test files: 168 pass / 0 fail / 0
`test.failing`.

## Sync with #3907 (`main` @ `325a536fb`)

#3907 keeps at least one active admin and rechecks access on live connections. In `src/be/db.ts`
it adds one import, refuses to delete the last active admin (`assertNotLastAdmin` in
`deleteUser`), and publishes a user access topic after a user is deactivated or deleted. None of
it touches a workflow guard, ordering or write path, so the `.tla` and `.cfg` files are unchanged.
ACTIONS.md re-pins every `db.ts` line (+1 from the import); the cited code is byte-identical.

Every config keeps its verdict, and every config that holds keeps its distinct-state count, from
the #3895 run (tla2tools 2026.11.19, BFS, `-workers 4 -deadlock`, `-workers 8` for
`Probe-join-retry-sweep.cfg`; the `.tla`, `.cfg` and jar hashes are unchanged, so every verdict
comes from the cache). The same ten test files: 168 pass / 0 fail / 0 `test.failing`.

## Sync with #3925, #3930 and #3940 (`main` @ `55664c508`)

#3925 records a `script_runs` history row for every settled `swarm-script` attempt: after
`executeStep`'s settle (in its `finally`), in the retry poller before its walk and before the hold
release, in the foreach driver, and for a `swarm-script` validator. The row reads the settled step
and writes only `script_runs`, never throws, and changes no run or step state. Its one effect on
modelled behavior is an extra await before the actor's next modelled action (`WBatchEnd`, the
poller's walk, `PRel`), a gap every other actor already interleaves in, so the existing actions
over-approximate it and the `.tla` and `.cfg` files are unchanged. #3940 makes the SQLite client
refuse every statement after a rolled-back attempt, savepoint or engine-side rollback instead of
letting it commit alone in autocommit mode; that makes the model's "one transaction is one atomic
action or none" assumption exact and moves no guard. #3930 only parses metric definitions in
`db.ts`. ACTIONS.md re-pins every `engine.ts`, `retry-poller.ts`, `validation.ts` and SQLite
`client.ts` line, and corrects fourteen bare citations that earlier re-pins had left stale.

Every config keeps its verdict, and every config that holds keeps its distinct-state count, from
the #3907 run (tla2tools 2026.11.19, BFS, `-workers 4 -deadlock`, `-workers 8` for
`Probe-join-retry-sweep.cfg`; the `.tla`, `.cfg` and jar hashes are unchanged, so every verdict
comes from the cache). The same ten test files: 168 pass / 0 fail / 0 `test.failing`.

## Sync with #3948, #3949, #3950, #3951, #3952, #3955 and #3964 (`main` @ `afcefca67`)

#3955 changes the `E1` guard. The `task.*` listeners now read the step first (`waiting`, in the
event's run) and move it only when the task bound to the step is the event's task and already
holds the event's status (`boundTaskInStatus`); the step output comes from that task row. Before,
`isStaleTaskEvent` dropped an event only when another task was bound, so an event for a row whose
task a retry had detached went on. `E1` now requires `Bound(i, g)` (the event's generation is still
bound and not detached) instead of `tg = g`. `TaskFinish` sets the bound task's status before it
queues the event, as the db mutators emit after commit, so the status half always holds for a
modelled event; bus events with no task id, or for a task that is still open, are not modelled.
The late foreach path (`recordLateForeachOutcome`) now runs after the step and task checks and
still writes nothing for a modelled row.

The other PRs touch no modelled guard, ordering or write path. #3951 reopens a failed task in
place, but refuses a workflow-owned task (`workflow_owned`), so a step's bound task never leaves a
terminal status. #3950 adds dependency checks to task claims and creates, #3952 adds batch DAG task
creation and #3964 adds `onDependencyFailed` to batch plans and clears stale active sessions; the
agent-task executor creates its task with no `dependsOn`, so none of them reaches a workflow task.
#3949 adds an `admitted` flag to the trigger's `accept` hook, and #3948 only adds a provider.
ACTIONS.md re-pins every `engine.ts` (+1 after the hook type), `resume.ts`, `db.ts` and
`db/tasks/write.ts` line, including seventeen bare `engine.ts` citations that follow another file's
name on the same row, and fixes four `resumeFromChildRun` citations that earlier re-pins had left
stale.

The guard only drops events, so it can only shrink a state space. Re-run with tla2tools 2026.11.19,
BFS, `-workers 4 -deadlock` (`-workers 8` for `Probe-join-retry-sweep.cfg`; the `.tla` changed, so
no verdict comes from the cache). Every config keeps its verdict, and every config that holds keeps
its distinct-state count from the #3925 / #3930 / #3940 run (for example `Probe-child-run.cfg`
7,825,516, `Probe-join-retry.cfg` 3,014,429, `Probe-checkpoint-throw.cfg` 1,569,285): no reachable
state has a `waiting` row whose task a retry detached with the event's generation, so the old and
new guards agree on every modelled behavior. Distinct states and trace lengths at a violation vary
with worker scheduling. The same ten test files: 168 pass / 0 fail / 0 `test.failing`; #3955's
`src/tests/workflow-resume-task-row.test.ts`: 8 pass / 0 fail.

## Sync with #3661, #3991 and #3993 (`main` @ `e6d153f58`)

#3661 changes how `cancelWorkflowRunRows` counts the pending approvals the step-cancel trigger
closes. Inside the same transaction, before the step cancel, it now runs one read-only SQL
aggregate over the pending approvals of the tree's open steps (`summarizeTreeStepPendingApprovals`,
SQL `summarizePendingApprovalsOfOpenSteps`) instead of listing every run's pending approvals, and
the after-commit telemetry hook records that count. It adds no write and moves no guard or step or
run write; approvals are not modelled, so `Cancel` is unchanged. #3991 and #3993 only add two
exports to `src/be/db.ts` (agent names by id, recently cancelled task ids) and a task-id read in
`db/tasks/write.ts` below every cited line; none reaches a workflow guard, ordering or write path.
The `.tla` and `.cfg` files are unchanged. ACTIONS.md re-pins every `resume.ts`, `db.ts`,
`storage/workflows.ts` and `workflow-runs.ts` line; the cited code is byte-identical apart from the
`Cancel` row's approval count.

Re-run with tla2tools 2026.12.06 (the install was refreshed, so no verdict comes from the cache),
BFS, `-workers 4 -deadlock` (`-workers 8` for `Probe-join-retry-sweep.cfg`). All 47 configs keep
their verdicts, and every config that holds keeps its distinct-state count (for example
`Probe-child-run.cfg` 7,825,516, `Probe-join-retry.cfg` 3,014,429, `Probe-checkpoint-throw.cfg`
1,569,285); distinct states and trace lengths at a violation vary with worker scheduling. The same
ten test files plus `src/tests/workflow-resume-task-row.test.ts`: 176 pass / 0 fail / 0
`test.failing`.

## Sync with #4013 (`main` @ `24f57733f`)

#4013 keeps the test-mode environment key out of the injectable global configs and filters it out
of `getResolvedConfig`, so a worker never exports it. Both edits sit in the config readers of
`src/be/db.ts`, outside every workflow guard, ordering and write path, so the `.tla` and `.cfg`
files are unchanged. ACTIONS.md re-pins every `db.ts` line (+1 from the import up to
`getResolvedConfig`, +5 after it); the cited code is byte-identical.

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 8` for `Probe-join-retry-sweep.cfg`). All 47 configs keep their
verdicts and distinct-state counts (for example `Probe-child-run.cfg` 7,825,516,
`Probe-join-retry.cfg` 3,014,429, `Probe-checkpoint-throw.cfg` 1,569,285). The same eleven test
files: 156 pass / 0 fail / 0 `test.failing`. The drop from 176 is #4012, which cut 20 low-value
tests from these files; none of them is a repro this spec cites.

## Sync with #4066 (`main` @ `3fb555934`)

#4066 records which schedule triggered a workflow run. `createRunWithInitialState` passes the
schedule id into the same run INSERT that `IStart` models (`scheduleId`, migration 424), and the run
list and count reads gain a schedule filter. No start, walk, step or recovery guard reads the new
column, so `IStart` is unchanged. The readiness preflight now reuses an earlier failed setup run of
the same UTC day only when it has the same schedule, so two schedules hitting the same broken
workflow each keep their own failed row. That branch stays outside the model, which assumes every
executor is ready. The `.tla` and `.cfg` files are unchanged. ACTIONS.md re-pins every `engine.ts`,
`db.ts`, `storage/workflows.ts`, `storage-sqlite/workflows.ts` and `workflow-runs.ts` line; the
cited code is byte-identical apart from the new column.

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 8` for `Probe-join-retry-sweep.cfg`). All 47 configs keep their
verdicts and distinct-state counts (for example `Probe-child-run.cfg` 7,825,516,
`Probe-join-retry.cfg` 3,014,429, `Probe-checkpoint-throw.cfg` 1,569,285). The same eleven test
files: 156 pass / 0 fail / 0 `test.failing`.

## Sync with #4081, #4100 and #4119 (`main` @ `d31b58fd2`)

#4081 renders a run's install params on every resume. The retry poller (`P2`), the running,
waiting, approval, orphan and foreach sweeps (`H2`, `H6`, `H16`), the task events (`E1`),
the user retry (`U1`) and `resumeFromChildRun` now read the graph through `getRenderedRunWorkflow`
(`run-definition.ts:10-16`): the same pinned definition `getRunWorkflow` returns, with its
`{{params}}` tokens rendered as the start already renders them. The render is a pure function of the
pin with no read or write of its own, so no guard, ordering or write path moves, and the model's
fixed graph stands for the rendered one. #4100 and #4119 only add a `db.ts` export each; #4108 (not in
the PR list, but it touches cited code) adds a deferral column to `completeTask` in
`db/tasks/write.ts`, above `skipTask` and `markWorkflowStepTaskSuperseded`. The `.tla` and `.cfg`
files are unchanged. ACTIONS.md re-pins every `recovery.ts` (+3 / +6 / +9), `db.ts` (+1) and
`db/tasks/write.ts` (+8) line and notes the rendered read on `IStart`'s pinning entry; the cited code
is byte-identical apart from that read.

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 8` for `Probe-join-retry-sweep.cfg`). All 47 configs keep their
verdicts and distinct-state counts (for example `Probe-child-run.cfg` 7,825,516,
`Probe-join-retry.cfg` 3,014,429, `Probe-checkpoint-throw.cfg` 1,569,285). The same eleven test
files: 156 pass / 0 fail / 0 `test.failing`; #4081's new `workflow-definition-pinning-recovery`
file: 9 pass / 0 fail.

## Sync with #4137 (`main` @ `4a9daf8e3`)

#4137 swaps the full agent read for a narrow agent-header read in `claimTask`, `claimOfferedTask`
and `getUnassignedTaskIdsForAgent` (`src/be/db.ts`) and in `getPendingTaskForAgent` and
`assignUnassignedTaskPending` (`db/tasks/write.ts`). Those are agent-eligibility checks on the task
claim and routing paths, outside every workflow guard, ordering and write path the model encodes,
so the `.tla` and `.cfg` files are unchanged. ACTIONS.md re-pins every `db.ts` line (+1 from the
import); the `db/tasks/write.ts` edits replace lines one for one, so `skipTask` keeps its lines.

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 8` for `Probe-join-retry-sweep.cfg`). All 47 configs keep their
verdicts and distinct-state counts (for example `Probe-child-run.cfg` 7,825,516,
`Probe-join-retry.cfg` 3,014,429, `Probe-checkpoint-throw.cfg` 1,569,285). The same eleven test
files: 156 pass / 0 fail / 0 `test.failing`; `workflow-definition-pinning-recovery`: 9 pass / 0
fail.

## Sync with #4169 (`main` @ `147f9cd4b`)

#4169 changes three modelled guards, now under the new fix flag F15 `FixRetryDisarm`:

- `P4` (`claimRetry`): a `failed` run is no longer revived. The queued retry is dropped
  (`dropStepRetry`, `nextRetryAt` NULL) unless the run has no `error`, no `finishedAt`, and this row
  is its only failed latest row. Every modelled run failure writes both columns, so in the model a
  `failed` run always drops the retry.
- `U2` (`retryFailedRun`'s claim transaction): it first disarms every queued retry of the run
  (`disarmWorkflowTreeRetries`), then resets to `pending` every node it will walk whose latest row
  is `failed`, not only the failed step. The node list is now computed before the transaction
  (still a read, `U1`).
- `awaitedNodeIds` (`WStart`'s seed filter and `WBatchEnd`'s gate): a node whose latest row is
  `pending` (the reset `U2` leaves) is awaited. `isUnstartedSelfEdge` exempts a self-loop; the
  model's graph has none.

F15 is on in every config that has F11 or F12 on (the configs that model current `main`) and off
in the older fix, control and calibration configs, which keep their verdicts and distinct-state
counts. New action property `PollerKeepsRunFailed` (Inv1c): the retry poller never moves a
`failed` run out of `failed`. New configs:

- `Probe-poller-revive-control.cfg` (F15 off, two leaf branches, sync outcomes, no sweep, no
  user action) finds it: `… XFail (A retry pending) → XFail (B retry pending) → P1 → P2 → P3 → P4 (B) → P5 → P7 (run failed) → PRel → P2 → P3 → P4 (A, run running)`. 745 distinct states, trace 26.
- `Probe-poller-revive.cfg` (F15 on): holds, 1,016 distinct states.
- `Probe-user-retry-disarm-control.cfg` (F15 off, the same graph with a user retry) finds CX9 as
  `ExecutesOnce`: `… P7 (run failed) → PRel → P2 → U1 → P3 → U2 (run running) → WStart → WPick → XDedup (new A) → P4 (old A) → P5 → P6 → XRun → XCkOk`. 16,590 distinct states, trace 35.
- `Probe-user-retry-disarm.cfg` (F15 on) still finds `ExecutesOnce`, at depth 37: a residual of
  CX9. `B` fails for good in the poller while the initial walk still has `A` in its batch. The user
  retries; `U2` disarms nothing yet (`A` has no row) and revives the run, so the stale initial
  walk's dedup inserts `A` and fails it with a retry pending, after the disarm. The retry walk,
  whose node list was read before `A` had a row, inserts a new `A` row while the poller claims the
  old one. 28,684 distinct states. Trace: `… XFail (B retry pending) → P1 → P2 → P3 → P4 (B) → P5 → P7 (run failed) → PRel → P2 → U1 → U2 (run running) → XDedup (stale walk, A) → XRun → XFail (A retry pending) → P1 → P2 → P3 → WStart → WPick → XDedup (new A) → XRun → P4 (old A) → P5 → P6 → XCkOk`.
  Not fixed by #4169; no repro test yet.
- `Probe-join-retry-user-control.cfg` (F15 off) keeps CX17: 1,049,429 distinct states, trace 31.

CX17 is closed: the reset `pending` row of `B` is awaited, so the retry walk's seed filter holds
`M`, and once that walk fails `B` with a retry pending the F12 gate holds it too. With F15 on,
`Probe-join-retry-user.cfg` still violates `JoinWaitsForRetry`, but through CX8's root (trace 32):
the initial walk's gate passes `B` while the poller runs it, `B` fails for good, the user retry
revives the run and re-runs `B` into a retry-pending row, and the stale initial walk then dedups
`M`: `… XFail (B retry pending) → P1 → P2 → P3 → P4 (B running) → WBatchEnd (gate passes M) → WPick → P5 → P7 (run failed) → U1 → U2 → WStart → WPick → XDedup (new B) → XRun → XFail (B retry pending) → XDedup (stale walk, M)`.

CX18 stays open, by a longer path. Its depth-42 trace needs the poller to revive the run a
branch failed (`P4`), which F15 removes. `Probe-join-retry-sweep.cfg` now finds `JoinWaitsForRetry`
at depth 51, with the revive coming from the task-completion claim (`E2`, CX19's root: it re-checks
only the step and the cancelled lineage, not a `failed` run). Both branches fail with a retry
pending; the poller re-runs `B` and parks it, and a sweep reads `B` as ready while it runs; the
poller then re-runs and parks `A`. `B`'s task fails for good and fails the run, `A`'s task
completes and its claim revives the run, so `A`'s walk seeds `M` past the terminally failed `B`,
while the stale recovery walk inserts a new `B` row and fails it with a retry pending before `M`'s
dedup. 75,537,014 distinct states. Trace: `… XFail (B) → XFail (A) → WBatchEnd → WFinal → P1 → P2 → P3 → H1 → P4 (B) → P5 → H2 (B ready) → P8 (B waiting) → PRel → H3 → P2 → P3 → P4 (A) → P5 → WStart (recovery walk, B) → P8 (A waiting) → TaskFinish (B fail) → TaskFinish (A ok) → E1 (B) → E1 (A) → ER (B, retries spent) → EF (run failed) → E2 (A completed, run running) → WStart (A's walk, M) → XDedup (new B) → XRun → XFail (B retry pending) → XDedup (M)`.

Re-run with tla2tools 2026.12.06, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-join-retry-sweep.cfg`); the `.tla` changed, so no verdict comes from the cache (all 52 configs, 5 new). Every
config with F15 off keeps its verdict, and the ones that hold keep their distinct-state counts
(`Fix-CX1` .. `Fix-CX7`, `Fix-CX11`, `Fix-CX13` unchanged). With F15 on, the holding configs
shrink a little, because a dropped retry prunes interleavings. `src/tests/workflow-tla-races.test.ts`
and the same ten workflow test files plus `workflow-resume-task-row` and
`workflow-definition-pinning-recovery` (including #4169's new cases in
`workflow-agent-task-retry`): 169 pass / 0 fail / 0 `test.failing`.

| Config | F15 | Result | Distinct states | Trace |
|---|---|---|---|---|
| `Workflows.cfg` | on | `JoinWaitsForBranches` violated (CX8) | 36,926 | 24 |
| `Long.cfg` | on | `JoinWaitsForBranches` violated (CX8) | 2,567,164 | 28 |
| `Cal-*`, `Ctl-*`, `Fix-CX*`, `Probe-cancel-finalize`, `Probe-input-await` | off | same verdicts; holding configs keep their counts | - | - |
| `Probe-poller-revive.cfg` / control (new) | on / off | holds / `PollerKeepsRunFailed` violated | 1,016 / 745 | - / 26 |
| `Probe-user-retry-disarm.cfg` / control (new) | on / off | CX9 residual / CX9 (`ExecutesOnce`) | 28,684 / 16,590 | 37 / 35 |
| `Probe-join-retry-user.cfg` / control (new) | on / off | CX8-rooted trace / CX17 | 1,499,881 / 1,049,429 | 32 / 31 |
| `Probe-join-retry.cfg` / control | on | holds / found | 2,955,205 / 1,516 | - / 19 |
| `Probe-join-retry-sweep.cfg` | on | CX18, revived by `E2` instead of the poller | 75,537,014 | 51 |
| `Probe-checkpoint-throw.cfg` | on | holds | 1,516,713 | - |
| `Probe-checkpoint-throw-sweep.cfg` / control | on | CX19 / pre-#3851 `CompletedRunQuiescent` | 183,526 / 197,626 | 28 / 29 |
| `Probe-child-run.cfg` / control | on | holds / CX12 | 7,146,196 / 800,231 | - / 39 |
| `Probe-child-run-crash.cfg` / control | on | holds / #2364 bug | 10,704 / 749 | - / 18 |
| `Probe-child-run-refusal.cfg` | on | holds | 16,395 | - |
| `Probe-child-run-unreadable.cfg` | on | CX14 (`TerminalNeverFails`) | 1,527 | 19 |
| `Probe-replay-unreadable.cfg` / control | on | CX14 / holds | 1,124 / 17,396 | 18 / - |
| `Probe-orphan-sweep.cfg` | on | CX15 | 7,632 | 36 |
| `Probe-successor-debt.cfg` / control | on | holds / CX16 | 335,124 / 344 | - / 18 |
| `Probe-task-crash.cfg` / control | on | holds / found | 4,584 / 626 | - / 18 |
| `Probe-task-retry.cfg` | on | CX12 | 1,515,965 | 38 |
| `Probe-task-skip.cfg` | on | holds | 178,432 | - |
| `Probe-task-skip-sweep.cfg` | on | CX12 | 2,927,217 | 38 |

## Sync with #4167 and #4205 (`main` @ `e0761bcd9`)

#4167 rewrites the join gate and the step claim, now under the new fix flag F16 `FixJoinTrace`:

- `WStart` / `WBatchEnd` (`readyBatch`, `stepRouting`, `hasPendingBranch`): the gate reads only the
  step rows. A join waits while any predecessor, walking up through nodes with no row, has a latest
  row that is `pending`, `running`, `waiting` or pending its retry, or was routed to and has no row.
  The walk's in-memory `completedNodeIds`, which counted a branch it had failed with a retry
  pending as done, no longer decides anything. A walk also re-checks the reached joins with no row
  at its start and after a `failed` outcome.
- `XDedup` (`getCurrentStepForNode`): a latest `failed` row is current, so the walk pauses on it
  instead of inserting a new row (a retry-pending row always; a terminal one while no predecessor
  completed after it).
- `P4`: the poller reserves its row in `executingSteps` before the claim, so a walk pauses on the
  poller's `running` row instead of re-claiming it, and the Case 7 sweep skips it.
- `P6`: the checkpoint, the successor lookup and, when there are successors, run -> `running` share
  one transaction with the successor-routing hold (`claimAndOweWalk`).

F16 is on in every config with F15 on except `Probe-join-retry-control.cfg` (kept off so it still
shows the pre-#3019 join), and off in the rest, which keep their verdicts and distinct-state
counts. New config `Probe-join-trace-control.cfg` is `Workflows.cfg` with F16 off and still finds
CX8. #4205 defers a timer wait while its step is still `running` in a live run; wait nodes are not
modelled (ACTIONS.md, "Unreadable replay state"), so it changes no action.

Closed by #4167 in the model, each checked against the code path that now stops it:

- CX8: the gate holds the join while the poller runs the branch (`running` latest row).
  `Probe-join-trace-control.cfg` (F16 off) keeps the trace.
- CX12: the walk's claim finds the branch's row pending its retry (`failed` current) or owned by the
  poller (`running`, reserved at `P4`), and pauses. `Probe-task-retry.cfg`,
  `Probe-task-skip-sweep.cfg` and `Probe-child-run-control.cfg` now hold.
- CX15: the Case 7 walk's claim finds `A` pending its retry and pauses instead of inserting a second
  row. `Probe-orphan-sweep.cfg` holds.
- CX19: the sweep's walk finds `B`'s settled `failed` row current (no predecessor completed after
  it) and pauses instead of dispatching a second task. `Probe-checkpoint-throw-sweep.cfg` holds.
- CX9's residual (#4169): the retry walk's claim finds the old `A` row pending its retry.
  `Probe-user-retry-disarm.cfg` holds.
- CX18: the stale recovery walk's claim finds `B`'s terminal `failed` row current (no predecessor
  completed after it) and pauses, so no new `B` row goes pending its retry before `M`'s claim.
  `Probe-join-retry-sweep.cfg` holds over its complete state graph.

### CX20 (pre-existing, found during this sync): a stale walk inserts the join after a user retry revived a branch its gate saw fail

The initial walk's batch runs `A` (fails with a retry pending) and `B` (completes). Before the
batch ends, the poller re-runs `A`, which fails for good and fails the run. The batch gate then
reads `B` completed and `A` terminally failed, a partial failure, so `M` is ready. Before the
walk's claim for `M`, the user retries: `U2` resets `A` to `pending` and sets the run `running`.
The claim re-checks only the run status and `M`'s own row, so it inserts `M` while `A` is
`pending`. Neither the gate (a read outside the claim) nor `retryFailedRun` (it does not wait for a
live walk) covers that window. CX8 and CX17 hid this trace because they were shorter.

- Property: `JoinWaitsForBranches` (Inv3c). `Workflows.cfg`, 209,181 distinct states, trace 27.
  Trace: `… XFail (A retry pending) → WPick → XDedup (B) → XRun → P1 → P2 → P3 → P4 (A) → P5 → XCkOk (B) → P7 (A failed, run failed) → WBatchEnd (gate passes M) → WPick → U1 → U2 (A pending, run running) → XDedup (M)`.
- `Probe-join-retry-user.cfg` finds the same window as `JoinWaitsForRetry` (trace 33, branches
  swapped): the retry walk re-runs `B` into a retry-pending row before the stale `XDedup (M)`.
- Re-checking the gate inside the join's claim transaction would close it. No repro test yet.

Re-run with tla2tools 2026.12.06, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-join-retry-sweep.cfg`); the `.tla` changed, so no verdict comes from the cache (all 53
configs, 1 new). Every config with F16 off keeps its verdict, and the holding ones keep their
distinct-state counts. `Long.cfg` was stopped after 87 minutes with no violation through depth 34
(58,752,875 distinct states, 22.7M left on the queue), so it has no verdict this sync. The 13
workflow test files (`workflow-tla-races` and the twelve from the last sync, plus
`workflow-wait-time` for #4205): 199 pass / 0 fail / 0 `test.failing`.

| Config | F16 | Result | Distinct states | Trace |
|---|---|---|---|---|
| `Workflows.cfg` | on | `JoinWaitsForBranches` violated (CX20) | 209,181 | 27 |
| `Probe-join-trace-control.cfg` (new) | off | `JoinWaitsForBranches` violated (CX8) | 36,944 | 25 |
| `Long.cfg` | on | stopped, no violation through depth 34 | 58,752,875+ | - |
| `Cal-*`, `Ctl-*`, `Fix-CX*`, `Probe-cancel-finalize`, `Probe-input-await`, the F15 controls | off | same verdicts; holding configs keep their counts | - | - |
| `Probe-join-retry.cfg` / control | on / off | holds / found | 2,956,795 / 1,116 | - / 19 |
| `Probe-join-retry-user.cfg` | on | CX20 window (`JoinWaitsForRetry`) | 1,610,858 | 33 |
| `Probe-join-retry-sweep.cfg` | on | holds (CX18 closed) | 156,259,430 | - |
| `Probe-user-retry-disarm.cfg` | on | holds (CX9 residual closed) | 88,598 | - |
| `Probe-poller-revive.cfg` | on | holds | 1,016 | - |
| `Probe-checkpoint-throw.cfg` | on | holds | 1,552,481 | - |
| `Probe-checkpoint-throw-sweep.cfg` / control | on | holds (CX19 closed) / pre-#3851 `CompletedRunQuiescent` | 7,058,208 / 258,423 | - / 29 |
| `Probe-child-run.cfg` / control | on | holds / holds (CX12 closed) | 6,425,346 / 2,670,014 | - |
| `Probe-child-run-crash.cfg` / control | on | holds / #2364 bug | 10,704 / 540 | - / 18 |
| `Probe-child-run-refusal.cfg` | on | holds | 16,395 | - |
| `Probe-child-run-unreadable.cfg` | on | CX14 (`TerminalNeverFails`) | 1,354 | 19 |
| `Probe-replay-unreadable.cfg` / control | on | CX14 / holds | 1,159 / 17,396 | 18 / - |
| `Probe-orphan-sweep.cfg` | on | holds (CX15 closed) | 8,631 | - |
| `Probe-successor-debt.cfg` / control | on | holds / CX16 | 335,124 / 347 | - / 18 |
| `Probe-task-crash.cfg` / control | on | holds / found | 4,584 / 556 | - / 18 |
| `Probe-task-retry.cfg` | on | holds (CX12 closed) | 5,862,566 | - |
| `Probe-task-skip.cfg` | on | holds | 178,432 | - |
| `Probe-task-skip-sweep.cfg` | on | holds (CX12 closed) | 8,595,582 | - |

## Sync with #4231 (`main` @ `a4e6258eb`)

#4231 lets `createTaskExtended` (`src/be/db.ts`) copy the parent's `metadata` onto a child task that
opts in, and stores `metadata` as one more column of the same task INSERT. The INSERT keeps its F9
`getStepExecutionBlock` check in the same transaction and adds no run or step write, so `XRun` and
`XTaskIns` are unchanged and the `.tla` and `.cfg` files are unchanged. ACTIONS.md re-pins every
`db.ts` line (+3 past the parent inheritance block, +4 past the INSERT); line shifts only.

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 8` for `Probe-join-retry-sweep.cfg`). All 52 checked configs keep
their verdicts and distinct-state counts from the #4167 table above, including `Workflows.cfg`
(`JoinWaitsForBranches` violated, CX20, 209,181 distinct states). `Long.cfg` was not re-run, so it
has no verdict this sync. The same 13 workflow test files: 199 pass / 0 fail / 0 `test.failing`.

## Sync with #4236, #4250, #4260 and #4263 (`main` @ `76976aa03`)

#4236 moves the walk finalizer's completed/failed split into `settledRunOutcome` (`engine.ts:722-741`)
and makes the retry poller's `completeRunIfSettled` (`P9`) write it too. Before, `P9` wrote a blind
`completed` with no error once the run settled, so when the last branch finished in the poller
(a leaf that succeeds on its retry), a sibling that had failed for good went unreported, and the
`failed` outcome the walk finalizer gives a run with no completed non-trigger row was skipped. The `.tla` now defines `SettledOutcome` once and uses it in both `WFinal`
(unchanged meaning) and `P9` (F1 branch). In the model `P9` always follows the poller completing a
non-trigger row, so it still writes `completed`; a scratch invariant (`P9` sees a completed
non-trigger row) held on `Probe-task-skip.cfg`, `Probe-orphan-sweep.cfg` and
`Probe-successor-debt.cfg`, and every config below keeps its verdict and distinct-state count.

#4260 adds a second in-transaction recheck to the run start (the per-minute event cap, `skipped`
with `rate-cap`, the same shape as the #2572 cooldown recheck) and stores the run's origin chain as
one more column of the run INSERT. Both read or write only other runs' rows or a column no guard
reads, so `IStart` is unchanged (ACTIONS.md, `IStart`). Its task-event dispatch runs after commit and
starts other runs. #4250 and #4263 only move `db.ts` lines (#4263's Slack session share runs after
the task INSERT commits). ACTIONS.md re-pins every changed file's lines and corrects four stale bare
citations.

Re-run with tla2tools 2026.12.06, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-join-retry-sweep.cfg`); the `.tla` changed, so no verdict comes from the cache (52 configs;
`Long.cfg` not re-run, no verdict this sync). Every config keeps its verdict from the #4167 table,
and every holding config keeps its distinct-state count. The same 13 workflow test files: 199 pass /
0 fail / 0 `test.failing`.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX20) | 209,315 | 27 |
| `Probe-join-trace-control.cfg` | `JoinWaitsForBranches` violated (CX8) | 34,980 | 23 |
| `Cal-bf12ab53.cfg` / control | found / holds | 216 / 160 | 11 / - |
| `Cal-d4753302.cfg` / control | found / found | 4,070 / 2,989 | 32 / 32 |
| `Fix-CX1` .. `Fix-CX7`, `Fix-CX11`, `Fix-CX13` | all hold | 4,073 / 471,850 / 308,120 / 113,010 / 26,296 / 3,325 / 3,778 / 78,384 / 3,937 | - |
| `Ctl-CX2` .. `Ctl-CX7`, `Ctl-CX11` | all find their CX | 1,150 / 2,349 / 29,149 / 7,555 / 271 / 1,024 / 992 | 22 / 19 / 28 / 29 / 12 / 27 / 20 |
| `Probe-cancel-finalize.cfg` | CX13 found | 573 | 17 |
| `Probe-input-await.cfg` | CX6 found | 303 | 12 |
| `Probe-join-retry.cfg` / control | holds / found | 2,956,795 / 1,397 | - / 19 |
| `Probe-join-retry-user.cfg` / control | CX20 window / found | 1,452,258 / 757,200 | 33 / 31 |
| `Probe-join-retry-sweep.cfg` | holds (CX18 closed) | 156,259,430 | - |
| `Probe-user-retry-disarm.cfg` / control | holds / found | 88,598 / 13,880 | - / 35 |
| `Probe-poller-revive.cfg` / control | holds / found | 1,016 / 729 | - / 26 |
| `Probe-checkpoint-throw.cfg` | holds | 1,552,481 | - |
| `Probe-checkpoint-throw-sweep.cfg` / control | holds / pre-#3851 `CompletedRunQuiescent` | 7,058,208 / 253,820 | - / 29 |
| `Probe-child-run.cfg` / control | holds / holds | 6,425,346 / 2,670,014 | - |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug | 10,704 / 663 | - / 18 |
| `Probe-child-run-refusal.cfg` | holds | 16,395 | - |
| `Probe-child-run-unreadable.cfg` | CX14 (`TerminalNeverFails`) | 1,412 | 19 |
| `Probe-replay-unreadable.cfg` / control | CX14 / holds | 1,098 / 17,396 | 18 / - |
| `Probe-orphan-sweep.cfg` | holds | 8,631 | - |
| `Probe-successor-debt.cfg` / control | holds / CX16 | 335,124 / 349 | - / 18 |
| `Probe-task-crash.cfg` / control | holds / found | 4,584 / 837 | - / 18 |
| `Probe-task-retry.cfg` | holds | 5,862,566 | - |
| `Probe-task-skip.cfg` | holds | 178,432 | - |
| `Probe-task-skip-sweep.cfg` | holds | 8,595,582 | - |

## Sync with #4276 and #4289 (`main` @ `d542d2d4f`)

#4276 makes `read-messages` advance an agent's channel read mark only through the newest message it
returned (`updateReadState` in `src/be/db.ts`, `advanceChannelLastRead` in the messaging
repository). #4289 adds one `enqueueChatRelay` export to `src/be/db.ts` for Chat SDK relays. Both
change messaging and chat relay rows only, outside every workflow guard, ordering and write path, so
the `.tla` and `.cfg` files are unchanged. ACTIONS.md re-pins every `db.ts` line (+1 from the
export, +13 past `updateReadState`); line shifts only.

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 8` for `Probe-join-retry-sweep.cfg`). All 52 checked configs keep
their verdicts and distinct-state counts from the #4236 table above, including `Workflows.cfg`
(`JoinWaitsForBranches` violated, CX20, 209,315 distinct states). `Long.cfg` was not re-run, so it
has no verdict this sync. The same 13 workflow test files: 199 pass / 0 fail / 0 `test.failing`.

## Sync with #4311, #4328 and #4334 (`main` @ `8707762389`)

#4311 adds a third run principal, `{ ok: "extension" }`: `decideWorkflowRunPrincipal` returns it for a
workflow a principal-mode extension's package manages, after one more read inside the run-start
transaction. The `swarm-script` executor runs that run's nodes as the extension, the `sub-workflow`
executor refuses it with a `failed` result before any child start, and the script history row
records the extension as its actor. #4334 refuses, in `buildInitialRunState`, a run of such a
workflow whose input names a server reference (a secret or env value); the refusal returns a
`failed` initial state before the run row exists, exactly like the input resolution failure next to
it. #4328 only adds `creatorExtensionId` to the `task.created` event `createTaskExtended` emits after
commit. None adds a run or step write, moves a guard or changes an ordering: the principal and the
sub-workflow refusal are the `fail` outcome `XRun` already picks, and the start refusal is the
readiness-style setup failure the model leaves out (its trigger always starts the run). The `.tla`
and `.cfg` files are unchanged. ACTIONS.md re-pins every shifted line (`engine.ts` +1 / +7 / +17,
`run-principal.ts` +10 / +16 / +22, `script-step-runs.ts` +1 / +3, `sub-workflow.ts` +7, `db.ts`
+1 / +4 / +5, `storage/workflows.ts` +1 / +3) and notes the three changes in the `IStart` and
`XChild` rows and the readiness note.

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 8` for `Probe-join-retry-sweep.cfg`). All 52 checked configs keep
their verdicts and distinct-state counts from the #4236 table above, including `Workflows.cfg`
(`JoinWaitsForBranches` violated, CX20, 209,315 distinct states). `Long.cfg` was not re-run, so it
has no verdict this sync. The same 13 workflow test files: 199 pass / 0 fail / 0 `test.failing`.

## Sync with #4339, #4348, #4349, #4352, #4353, #4378 and #4390 (`main` @ `fbd73d739e`)

#4352 and #4353 add failures that skip the retry policy. Before them the model let a branch fail
only through its policy, so with `MaxRetries = 1` a walk's first attempt always queued a retry. Two
outcomes in `BranchOutcomes` now cover the rest, both settled through the F8 fence:

- `"refuse"`: the executor returns `failed` with `retryable: false`. #4353 refuses a node of a run
  that an extension started before its executor runs (`base.ts:125-127`), #4352 refuses an inline
  script node of a run that acts as an extension (`script.ts:159-168`). The step and the run fail in one transaction, on a
  first attempt too (`XRefuse`), and in the poller whatever the row's `retryCount` (`P7NoRetry`).
- `"halt"`: the executor succeeds and its `mustPass` validation stops the step. #4352 changes the
  guard: a validator that failed with `retryable: false` now halts even with a `validation.retry`
  (`validation.ts:135`). In a walk the step fails for good and the run stays live (`XHalt`,
  `engine.ts:1341-1348`); in the poller the run fails too (`P7NoRetry`, `retry-poller.ts:246-256`). A
  `mustPass` validation without a retry policy took this path before #4352 as well, and the model did
  not have it.

#4349 adds a refusal between the agent-task executor's bound-task read and its insert
(`agent-task.ts:126-129`). It keeps the retry policy, so on a first call it is the `fail` outcome
`XRun` and `P5` already pick; `TaskIns` now also allows it on a re-claimed row.

The other changes add no run or step write and move no guard, and an existing action covers each:
#4348's wait for a script run slot runs inside the step deadline (`XRun` takes longer, or fails) and
the poller never waits (`P5` fails); #4353's refused start leaves no run (an `IStart` that never
fires), its refused retry only reads (a `U1` that never fires), and its two callbacks write no run or
step; #4378 adds a column to the approval INSERT and lets more callers cancel an approval (`Cancel`;
approvals are not modelled); #4390 narrows the owner read of the principal decision (`IStart`). #4339
only moves `db.ts` lines.

Four new configs check the new outcomes against the current flags, and all hold:

- `Probe-no-retry.cfg`: join graph, all five outcomes, user cancel. A refused or halted branch never
  lets the join run early, and a completed run stays completed and quiescent.
- `Probe-no-retry-sweep.cfg`: leaves, one heartbeat sweep. No second execution of a refused or halted
  step.
- `Probe-no-retry-user.cfg`: leaves, a user retry. A refusal fails the run while the refusing walk is
  still live, so the user can retry before that walk ends; the two walks still execute each node
  once. `CompletedRunQuiescent` is left out, as in `Probe-user-retry-disarm.cfg`: the user retry's
  reset `pending` row is orphaned and a stale walk's finalizer does not count it (CX10, still open).
  That violation does not need the new outcomes: with `{"ok", "fail"}` TLC finds it too (trace 32,
  26 with a refusal).
- `Probe-task-crash-refusal.cfg`: a re-claimed agent-task row that is refused, before or after its
  bound-task read, never leaves a second task.

No new counterexample.

Re-run with tla2tools 2026.12.16, BFS, `-workers 4 -deadlock` (`-workers 8` for
`Probe-join-retry-sweep.cfg`); the `.tla` changed, so no verdict comes from the cache (56 configs, 4
new; `Long.cfg` not re-run, no verdict this sync). All 52 earlier configs keep their verdicts from the
#4236 table, and every one of them that holds keeps its distinct-state count, so the `TaskIns` change
adds no state to them. Counts at a violation vary with worker scheduling. The same 13 workflow test
files (with #4348's new case in `workflow-agent-task-retry`): 200 pass / 0 fail / 0 `test.failing`;
#4353's `extension-workflow-trigger`: 14 pass / 0 fail.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Probe-no-retry.cfg` (new) | holds | 3,004,033 | - |
| `Probe-no-retry-sweep.cfg` (new) | holds | 32,564 | - |
| `Probe-no-retry-user.cfg` (new) | holds | 338,198 | - |
| `Probe-task-crash-refusal.cfg` (new) | holds | 8,292 | - |
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX20) | 184,854 | 27 |
| `Probe-join-retry-user.cfg` / control | CX20 window / found | 1,499,460 / 1,100,394 | 32 / 32 |
| `Probe-join-retry-sweep.cfg` | holds | 156,259,430 | - |
| `Probe-child-run-unreadable.cfg`, `Probe-replay-unreadable.cfg` | CX14 (`TerminalNeverFails`) | 1,217 / 943 | 18 / 18 |
| `Cal-*`, `Ctl-*`, `Fix-CX*` and every other `Probe-*` config | verdict and holding count as in the #4236 table | - | - |


## Sync with #4387, #4392, #4397, #4404, #4406, #4445 and #4450 (`main` @ `0408c96340`)

Two of the seven change modelled actions.

#4406 changes how a settled run is classified (`settledRunOutcome`, `engine.ts:765-790`). A run with
a step that failed for good used to complete when any non-trigger step had completed. It now
completes only when a branch end completed: a node with no next target whose latest row completed
(F17 `FixBranchEnds`). In this graph a chain fails at its end only when the join itself fails, so the
new constant `JoinHalts` lets the join's `mustPass` validation halt. New invariant
`CompletedRunReachedEnd` (Inv3f). `Probe-branch-end.cfg` holds with F17 on;
`Probe-branch-end-control.cfg` turns it off and finds the bug #4406 fixed: `A` and `B` complete, `M`
halts, and the run commits `completed` (trace 23).

#4404 runs an agent-task node's `outputSchema` and `validation` on a completed task before its step
settles. Before, only the walk and the poller ran them, on a synchronous result, so the event and
the sweep completed the step unchecked. The claim is now two actions, because the validator is
awaited:

- `CheckStart` (`H8C`, `E2C`): `validatingTasks`, a process-local set, admits one caller per task.
  Then the run, step, task and lineage are read outside any transaction.
- `CheckSettle` (`H8V`, `E2V`): one transaction re-reads all of them and writes the verdict. `pass`
  is the old claim. `error` fails the step and the run. `retry` queues the step with its task
  detached, or fails both when the budget is spent. `halt` fails the step, leaves the run `running`
  and always walks (`HWalk`, `EWalk`), so the walk finalizer classifies the run.

The new constant `TaskChecks` holds the verdicts a node may give; `{}` is a node with no check. The
live claim now also passes its task as owner, so `E2` is fenced on the task still being bound, as
`H8` was. That adds no state. The same checks on a re-claimed row whose task had already completed
are not new, but the model did not have them (`XCheckFails`, `P6Retry`).

This sync also corrects one claim in `ACTIONS.md`: a claim with no successors takes no
successor-routing hold, so fusing it with the walk that follows (`H8` on a leaf) hides a short gap.
The checked claims model that gap and every probe below holds with it.

The other five PRs add no run or step write and move no guard. #4397 (`listActiveRunTriggers`) and
#4450 (`listApprovalsForTasks`) each add a read to `storage/workflows.ts`; #4387, #4392 and #4445
only move `db.ts` lines. #4431, not in this batch, changed `script.ts` since the last pin: its new
refusal of an agent-authored run is one more source of the `refuse` outcome (`XRefuse`).

New configs:

- `Probe-task-checks.cfg`: join graph, all four verdicts, user cancel.
- `Probe-task-checks-sweep.cfg`: one checked leaf, the live event against two heartbeat sweeps.
- `Probe-task-checks-halt-sweep.cfg`: two leaves, `pass` and `halt`, one sweep. A halt walks an empty
  list, and that walk has no hold until it starts.
- `Probe-task-checks-crash.cfg`: one checked branch and its successor, one crash, two sweeps.
- `Probe-task-checks-user.cfg`: two leaves, `pass` and `error`, a user retry while a sibling check is in
  flight. `CompletedRunQuiescent` is left out, as in `Probe-no-retry-user.cfg` (CX10; found without
  the checks too).
- `Probe-branch-end.cfg` / `-control.cfg`: see #4406 above.
- `Probe-crash-fanout.cfg`: CX21 below.

### CX21 (pre-existing, found during this sync): a crash in a fan-out drops a branch that has no row yet

`T` completes and its walk starts the batch `{A, B}`. `A` dispatches its task and parks, which sets
the run `waiting`. The process crashes before `B`'s step row is inserted. The rows then say: `T`
completed, `A` waiting, nothing for `B`. The boot sweep re-walks only `running` runs
(`recoverRunningRuns`, `recovery.ts:103`), and no waiting-run case looks for a routed node with no
row. When `A`'s task completes, its claim routes only `A`'s own successors, and `finalizeOrWait` (or
the walk finalizer, with a join) sees no live row and commits `completed`. `B` never runs, and the
run reports no error.

- Invariant: `CompletedRunRouted` (Inv3d), which until now was checked only without a crash.
  `Probe-crash-fanout.cfg`, 1,032 distinct states, trace 18.
  Trace: `… XCkOk (T) → WBatchEnd → WPick → XDedup (A) → XRun → XCkWait (A waiting, run waiting) → Crash → TaskFinish (A ok) → E1 → E2 (A completed, no successors) → EFin (run completed)`.
- It needs neither #4404 nor #4406: the config sets `TaskChecks = {}`.
- Replayed against `recoverIncompleteRuns` with a scratch test (not committed) that writes the rows
  the crash leaves: two sweeps change nothing, and after `A`'s task completes the run is `completed`
  with no row for `B`. No repro test in the suite yet.
- The window is short for a plain fan-out, because the batch inserts its rows together. Reading the
  routed nodes with no row in the waiting-run recovery, or in the finalizers, would close it.

### Read from the code, not reproduced

Two effects of the checks on a re-claimed row (a crash between the dispatch and the park, then the
task completes). Neither breaks a modelled property.

- A `retry` verdict keeps the completed task bound (`engine.ts:1354-1373`, `retry-poller.ts:258-276`),
  unlike the event and sweep paths, which detach it. The next attempt reads the same output, so the
  budget is spent with no fresh task.
- The check reads the task's output as the stored string (`agent-task.ts`, the bound-task read),
  while the event and sweep paths parse JSON first. A schema that expects an object can reject a
  valid result there.

Re-run with tla2tools 2026.12.16, BFS, `-workers 4 -deadlock` (`-workers 12` for
`Probe-join-retry-sweep.cfg`); the `.tla` changed, so no verdict comes from the cache (64 configs, 8
new; `Long.cfg` not re-run, no verdict this sync). All 56 earlier configs keep their verdicts from the
#4236 and #4353 tables, and every one of them that holds keeps its distinct-state count, so F17 and
the task fence on `E2` add no state to them. Counts and trace lengths at a violation vary with worker
scheduling. The same 13 workflow test files: 207 pass / 0 fail / 0 `test.failing`;
`extension-workflow-trigger`: 14 pass; the engine, convergence and validation files next to them
(`workflow-engine-v2`, `workflow-convergence`, `workflow-retry-validation`,
`workflow-validation-port-routing`): 68 pass.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Probe-branch-end.cfg` / control (new) | holds / `CompletedRunReachedEnd` violated (fixed by #4406) | 16,657 / 517 | - / 23 |
| `Probe-crash-fanout.cfg` (new) | `CompletedRunRouted` violated (CX21) | 1,032 | 18 |
| `Probe-task-checks.cfg` (new) | holds | 2,044,093 | - |
| `Probe-task-checks-sweep.cfg` (new) | holds | 27,190 | - |
| `Probe-task-checks-halt-sweep.cfg` (new) | holds | 8,653,712 | - |
| `Probe-task-checks-crash.cfg` (new) | holds | 52,813 | - |
| `Probe-task-checks-user.cfg` (new) | holds | 9,218,770 | - |
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX20) | 144,835 | 29 |
| `Probe-join-retry-user.cfg` / control | CX20 window / found | 1,644,489 / 716,553 | 34 / 31 |
| `Probe-join-retry-sweep.cfg` | holds | 156,259,430 | - |
| `Probe-child-run-unreadable.cfg`, `Probe-replay-unreadable.cfg` | CX14 (`TerminalNeverFails`) | 1,544 / 1,212 | 20 / 19 |
| `Cal-*`, `Ctl-*`, `Fix-CX*` and every other `Probe-*` config | verdict and holding count as in the earlier tables | - | - |

## Sync with #4487, #4498, #4510, #4522 and #4528 (`main` @ `3f508178b0`)

#4510 and #4522 record which PR, issue, file or page a task is about, in a new `links` table. Three
of those writes sit inside transactions the model already has: `linkTaskVcs` and `linkTaskRequest`
run right after the task INSERT in `createTaskExtended`, after the F9 `getStepExecutionBlock` check,
and `linkTaskOutput` runs in the task completion transaction. Each runs in its own savepoint and
logs its error, so a failed link neither refuses the task nor rolls it back. On Postgres a
serialization conflict in that savepoint retries the whole outer transaction, as any other statement
in it does. The transactions stay one atomic action each (`TaskIns` in `XTaskIns` and `P5i`, the
dispatch in `XRun`, and `TaskFinish`), and no workflow guard reads `links`.

#4528 polls the provider for linked PRs and writes only `object_events`. #4498 lets a worker
container exchange the shared key for its own token and completes an agent row created with that
token. #4487 changes a usage total. None of them writes a run, a step or a task status, moves a
guard or changes an ordering, so the `.tla` and `.cfg` files are unchanged. ACTIONS.md re-pins every
`db.ts` line (+4 in `createTaskExtended`, +8 past `getSessionCostSummary`) and `db/tasks/write.ts`
line (+3), and notes the link writes in the `XRun` and `TaskFinish` rows.

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 12` for `Probe-join-retry-sweep.cfg`). All 64 checked configs keep
their verdicts and distinct-state counts from the #4404 / #4406 table above, including
`Workflows.cfg` (`JoinWaitsForBranches` violated, CX20, 144,835 distinct states). `Long.cfg` was not
re-run, so it has no verdict this sync. The same 13 workflow test files: 207 pass / 0 fail / 0
`test.failing`.

## Sync with #4525, #4538, #4543, #4548 and #4557 (`main` @ `9b2c6eb06c`)

#4543, #4548 and #4557 build a new inbox page. It reads failed workflow runs and pending approvals,
and stores "Done" and "Later" in `inbox_item_state`. Its Retry button creates a new task through
`POST /api/tasks`, without a workflow step, so it is not a `U2` user retry. #4557 also tells open
inboxes to reload: `publishInboxChanged` runs after commit, sets a one-second timer and publishes an
event without data. It is called where an approval is created, voted on or resolved, and from a new
`task.*` and run-finished listener on the workflow event bus. That listener does not await and writes
no row, so the resume listeners (`E1`, `E2`) see the same events in the same order.

#4525 changes which channel messages count as unread and writes only `channel_read_state`. #4538
changes who counts as trusted when `linkTaskVcs` writes its `links` row. The check runs inside the
savepoint of the task INSERT transaction, which stays one atomic action. None of the five writes a
run, a step or a task status, moves a guard or changes an ordering, so the `.tla` and `.cfg` files
are unchanged. ACTIONS.md re-pins every `db.ts` line (+1 in `createTaskExtended`, +6 past
`getUnreadMessages`, +7 past `createApprovalRequest`); the cited code is byte-identical.

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 12` for `Probe-join-retry-sweep.cfg`). All 64 checked configs keep
their verdicts and distinct-state counts from the #4404 / #4406 table above, including
`Workflows.cfg` (`JoinWaitsForBranches` violated, CX20, 144,835 distinct states). `Long.cfg` was not
re-run with BFS (the #4167 sync stopped it after 87 minutes). A random simulation of it, stopped after
four minutes (`-simulate -depth 120`, 469,781 short traces, 5,359,017 states checked), found no
violation. That is not a verdict. The same 13 workflow test files: 207 pass / 0 fail / 0
`test.failing`.

## Sync with #4570, #4588 and #4593 (`main` @ `39cf29cb61`)

#4588 and #4593 list and search what left the inbox. In the workflow repository they add one read,
`listSettledApprovals`, and no workflow guard uses it. #4588 also moves `rowToApprovalRequest` from
`db.ts` to `db/approvals.ts` without a change, so the approval resume and the recovery sweep still
read the same row, and changes which inbox writes publish the reload event.

#4570 lets a worker give back a steering message it had already marked `delivered`. The message
becomes a follow-up task in one transaction, as a rejected `pending` message already did. That task
has a parent task but no `workflowRunId` or `workflowRunStepId`, so the bound-task reads (`XRun`,
`P5i`, `H8`) never see it.

One more PR in this range is close to the model but changes no cited file. #4556 lets the scheduler
fire up to five due schedules at once, so two runs can start and walk at the same time. The model has
one run, and the cooldown is still rechecked in the transaction that inserts the run, so `IStart` is
unchanged.

None of these PRs writes a run or a step, moves a guard or changes an ordering, so the `.tla` and
`.cfg` files are unchanged. ACTIONS.md re-pins every `db.ts` line (+6, and -45 past
`upsertChannelActivityCursor`) and every `storage/workflows.ts` line (+15, and +34 past
`listApprovals`); the cited code is byte-identical.

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 12` for `Probe-join-retry-sweep.cfg`). All 64 checked configs keep
their verdicts and distinct-state counts from the #4404 / #4406 table above, including
`Workflows.cfg` (`JoinWaitsForBranches` violated, CX20, 144,835 distinct states). `Long.cfg` was not
re-run, so it has no verdict this sync. The same 13 workflow test files: 207 pass / 0 fail / 0
`test.failing`.

## Sync with #4631 (`main` @ `4b6779fdb1`)

#4631 shows a person only the approval requests that they may see. In the workflow repository it adds
an optional filter to the approval list (`visibleTo`, `ids`), which no workflow guard uses. In the
HTTP routes it adds an access check before a read, an answer or a cancel of one request.

Answering or cancelling a request can move a run, so the check was read against `Cancel` and the
approval resume. It never refuses the request of a workflow node: `human-in-the-loop` stores no source
task, and a request without one is visible to everybody. The buttons of a chat card and the MCP
cancel tool do not go through the check. Past it, the answer and the cancel write the same rows in the
same transactions as before.

It writes no run or step, moves no modelled guard and changes no ordering, so the `.tla` and `.cfg`
files are unchanged. ACTIONS.md re-pins every `storage/workflows.ts` line (+14, and +43 past
`approvalListTail`); the cited code is byte-identical. The cited `storage-sqlite/workflows.ts` lines
do not move.

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 12` for `Probe-join-retry-sweep.cfg`). All 64 checked configs keep
their verdicts and distinct-state counts from the #4404 / #4406 table above, including
`Workflows.cfg` (`JoinWaitsForBranches` violated, CX20, 144,835 distinct states). `Long.cfg` was not
re-run, so it has no verdict this sync. The same 13 workflow test files: 207 pass / 0 fail / 0
`test.failing`.

## Sync with #4660, #4662, #4667 and #4672 (`main` @ `338cb4d3a4`)

#4662 refuses to save a workflow whose step validator cannot run: a config that does not parse, or
an executor that is not registered. The check runs before a run exists. A definition stored earlier,
or seeded without the executor registry, still reaches the validator at run time and takes the exits
the model already has (`XHalt`, `XCheckFails`, `CheckSettle`, `P6Retry`, `P7NoRetry`). A validation
retry now stores the validator's error on the step instead of a fixed text; no guard reads that text.

#4660 lets a worker poll skip the pending tasks of a requester over their daily budget and start the
next one. The model holds a task as `run` from its insert until it ends, so this changes only when
`TaskFinish` fires, and the model already lets that happen at any later point or never.

#4667 makes the lazy expiry of a KV read delete the row only if it is still expired. No workflow guard
reads the KV store. #4672, in the same range, runs inline script steps as the reduced user by default.
It refuses an agent-authored run under the same condition as before (`XRefuse`).

None of the four changes a run, step or task status write, a modelled guard or an ordering, so the
`.tla` and `.cfg` files are unchanged. ACTIONS.md re-pins every `db.ts` line (+1), `db/tasks/write.ts`
line (+10), `validation.ts` line (-1 up to the `retry` result) and `script.ts` line (-1 / -2).

Every verdict comes from the cache (the `.tla`, the configs and tla2tools are unchanged), BFS,
`-workers 4 -deadlock` (`-workers 12` for `Probe-join-retry-sweep.cfg`). All 64 checked configs keep
their verdicts and distinct-state counts from the #4404 / #4406 table above, including
`Workflows.cfg` (`JoinWaitsForBranches` violated, CX20, 144,835 distinct states). `Long.cfg` was not
re-run, so it has no verdict this sync. The same 13 workflow test files, with #4662's new case in
`workflow-agent-task-retry`: 208 pass / 0 fail / 0 `test.failing`; `workflow-engine-v2`,
`workflow-convergence`, `workflow-retry-validation` and `workflow-validation-port-routing`: 68 pass;
#4672's `workflow-script-identity`: 22 pass / 3 skip.

## Sync with #4691 and #4710 (`main` @ `071284aee1`)

#4691 runs a node's `outputSchema` and `validation` on a finished approval, a finished wait and a
completed child run before the step settles. #4404 had done this for agent tasks only, so these three
routed their successors unchecked. All four kinds now share `validateAndSettle`, `checkStepResult`,
`settleStep` and `continueAfterResume`.

Three guards or orderings change:

- **A completed child settles in a second transaction.** `resumeFromChildRun` read the child and
  claimed the step in one transaction. Now the first one (`EC`, `HC`) settles only a failed child. A
  completed child's output leaves it, the checks run, and `settleStep` claims (`ES`, `HS`, then `E2V`
  or `H8V` for a checked node). A cancel, a sweep or a crash can land in between. The second
  transaction re-reads the step, its attempt, the run and the child, so a stale caller claims nothing.
- **The claim is also fenced on `retryCount`**, and the in-flight set is keyed by step and attempt
  when no task owns the step.
- **The approval sweep commits the timeout before it claims the step.** One transaction did both. A
  crash in between leaves a resolved approval on a waiting step, which the next sweep selects again.

The model gets the actions `ES` and `HS`, `TaskChecks` for sub-workflow branches, and the constant
`PortBranches`: every async branch is an approval or a wait, which always ends with a port and keeps
its request row when a check asks for a retry. Only the checked claim of these two kinds is modelled.

This sync also corrects the model. A sub-workflow row that queued a retry from the walk or the poller
kept its old child as the bound "task". The code looks a child up by attempt, so the next attempt has
none (`NextTask`).

#4710 changes the default folder of a repo clone. No workflow guard reads it; it moves every cited
`db.ts` line by one. #4724 merged after `071284aee1`, so its change to `claimStep` is left for the
next sync.

New configs:

- `Probe-child-checks.cfg`: join graph of sub-workflow branches, all four verdicts, user cancel.
- `Probe-child-checks-sweep.cfg`: one leaf, the live event against two heartbeat sweeps.
- `Probe-child-checks-crash.cfg`: one branch and its successor, one crash, also between the two
  transactions. `CompletedRunQuiescent` is left out as in `Probe-task-checks-crash.cfg`, and
  `CompletedRunReachedEnd` because of CX22. `Probe-child-checks-crash-end.cfg` checks the latter
  without the `halt` verdict.
- `Probe-port-checks.cfg`, `Probe-port-checks-sweep.cfg`, `Probe-port-checks-halt-sweep.cfg`: the same
  shapes as their `Probe-task-checks*` counterparts, with approval or wait branches.
- `Probe-check-halt-retry.cfg`: CX22 below.

### CX22 (pre-existing since #4404, found during this sync): the sweep completes a run whose only branch halted its check

`A`'s first attempt fails in the walk and queues a retry, so the run stays `running`. The heartbeat
sweep reads the steps, leaves `A` to the retry poller, and finds nothing else to walk. Before it opens
its `completeIfSettled` transaction, the poller runs the second attempt, `A` parks, its task finishes,
and the check halts. `settleStep` then marks `A` failed for good and leaves the run `running` for the
walk that classifies it. That walk has not started and a halt with no successors takes no hold, so
`completeIfSettled` sees no live row, no queued retry and no hold. It writes `completed` with no error.
The walk's finalizer then finds a terminal run and stops.

- Invariant: `CompletedRunReachedEnd` (Inv3f). `Probe-check-halt-retry.cfg`: agent-task branch, one
  sweep, no crash; 9,076 distinct states, trace 31.
  Trace: `… XFail (A, retry queued) → WFinal (run running) → H1 → H2 → P4 → P5 → P8 (A waiting) → PRel → H3 → TaskFinish → E1 → E2C → E2V (halt, A failed) → H4 (run completed)`.
- It needs #4404's halt, not #4691: the config has no child run and no approval. #4691 makes it
  reachable for sub-workflow, approval and wait steps too. With a sub-workflow branch, a crash before
  the park also reaches it: the re-claimed row queues the retry in the walk (trace 46).
- Replayed against `recoverIncompleteRuns`, the retry poller and `settleStep` with a scratch test (not
  committed) that holds the sweep at its `completeIfSettled` transaction. The run ends `completed` with
  no error. The same steps without the sweep end `failed`, "All branches failed. Failed nodes: A". No
  repro test in the suite yet.
- The window is narrow: the whole second attempt has to fit between the sweep's step read and its
  transaction. `completeIfSettled` could write `settledRunOutcome`, as the walk finalizer and, since
  #4236, the poller do. Then it does not matter which finalizer gets there first.

### Results

Re-run with tla2tools 2026.12.16, BFS, `-deadlock`, `-workers 4` (`-workers 12` for
`Probe-child-run.cfg`, `Probe-join-retry.cfg`, `Probe-join-retry-sweep.cfg`, `Probe-task-checks.cfg`,
`Probe-task-checks-halt-sweep.cfg`, `Probe-task-checks-user.cfg`, `Probe-task-skip-sweep.cfg`,
`Probe-no-retry.cfg` and `Probe-task-retry.cfg`). The `.tla` changed, so no verdict comes from an
earlier sync's cache (72 configs, 8 new; `Long.cfg` not re-run, no verdict this sync).

All 64 earlier configs keep their verdicts from the #4404 / #4406 table. Every one of them that holds
keeps its distinct-state count, except the four with sub-workflow branches: their state space grows
because a completed child settles in a second action. Counts and trace lengths at a violation vary
with worker scheduling.

All 66 `workflow*.test.ts` files: 1003 pass / 3 skip / 0 fail / 0 `test.failing`. Of those, the usual
13 files, with #4691's new case in `workflow-parallel-park`: 209 pass; `workflow-engine-v2`,
`workflow-convergence`, `workflow-retry-validation` and `workflow-validation-port-routing`: 68 pass;
`workflow-script-identity`: 22 pass / 3 skip.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Probe-child-checks.cfg` (new) | holds | 2,023,541 | - |
| `Probe-child-checks-sweep.cfg` (new) | holds | 109,261 | - |
| `Probe-child-checks-crash.cfg` (new) | holds | 387,982 | - |
| `Probe-child-checks-crash-end.cfg` (new) | holds | 262,514 | - |
| `Probe-port-checks.cfg` (new) | holds | 400,659 | - |
| `Probe-port-checks-sweep.cfg` (new) | holds | 4,128 | - |
| `Probe-port-checks-halt-sweep.cfg` (new) | holds | 97,016 | - |
| `Probe-check-halt-retry.cfg` (new) | `CompletedRunReachedEnd` violated (CX22) | 9,076 | 31 |
| `Probe-child-run.cfg` | holds | 17,570,352 (was 6,425,346) | - |
| `Probe-child-run-crash.cfg` / control | holds / #2364 bug | 21,412 (was 10,704) / 319 | - / 18 |
| `Probe-child-run-refusal.cfg` | holds | 27,862 (was 16,395) | - |
| `Probe-orphan-sweep.cfg` | holds | 13,067 (was 8,631) | - |
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX20) | 192,676 | 28 |
| `Probe-join-retry-user.cfg` / control | CX20 window / found | 1,432,231 / 1,076,193 | 34 / 32 |
| `Probe-join-retry-sweep.cfg` | holds | 156,259,430 | - |
| `Probe-crash-fanout.cfg` | `CompletedRunRouted` violated (CX21) | 990 | 17 |
| `Probe-child-run-unreadable.cfg`, `Probe-replay-unreadable.cfg` | CX14 (`TerminalNeverFails`) | 1,256 / 1,216 | 19 / 19 |
| `Cal-*`, `Ctl-*`, `Fix-CX*` and every other `Probe-*` config | verdict and holding count as in the earlier tables | - | - |

## Sync with #4714, #4716, #4724 and #4726 (`main` @ `19cfd19e16`)

#4724 changes one guard. A crash can land after an approval request or a wait is stored and before
its step parks. The step row stays `running` with no owner. `claimStep` re-claimed such a row for
sub-workflow (#2364) and agent-task steps (#3215) only. For an approval or a wait it inserted a second
row, and the executor looks its request up by step id, so it raised a second request next to the
first. Now `claimStep` also re-claims the row of a `human-in-the-loop` step, a `system-one-decision`
step with `humanReview` and a `wait` step, with the same step id and retry count, and the executor
finds what the attempt already stored.

The model gets the flag F18 `FixPortReclaim` in `XDedup`, and `PortBranches` may now be combined with
a crash. `XChild` gets one new outcome: a re-claimed `system-one-decision` row with no stored request
asks the model again, and the answer may need no review. F18 has an effect only with `PortBranches`
and a crash.

#4726 changes an order, not a guard. One bus event used to claim a wait, resume its run, then claim
the next one. Now it claims every wait it matches, then resumes them: in order within a run, at most
4 runs at once. Each claim is a `TaskFinish` and each resume an `E1`. The model already lets every
`TaskFinish` run before the first `E1`, so the new order needs no new action. A crash between the
claims and the resumes drops the queued resumes, and the waiting-run sweep (`H5`) selects those waits;
`Probe-port-crash*.cfg` cover it.

#4714 and #4716 change which Slack user a child task inherits from its parent. No workflow guard reads
it; they move every cited `db.ts` line past `createTaskExtended`'s parent block by six.

New configs:

- `Probe-port-crash.cfg`: one approval or wait branch and its successor, one crash, every check verdict.
- `Probe-port-crash-control.cfg`: the same with F18 off, the code before #4724.
- `Probe-port-crash-decision.cfg`: the same with a `system-one-decision` branch that may answer without
  a review. The `halt` verdict is left out: here a first attempt can queue a retry and the second can
  park and halt, which reaches CX22 without a crash.
- `Probe-port-crash-fanout.cfg`: two branches that join, one crash. `CompletedRunRouted` and
  `CompletedRunReachedEnd` are left out because of CX21, which this shape reaches as well (a branch
  with no row when the crash lands).

Read from the code, not a counterexample: an approval or wait row orphaned in a run that a sibling has
already parked is not re-claimed at the restart. `recoverRunningRuns` walks only `running` runs, Case 7
selects only sub-workflow rows, and the approval and wait sweeps need a `waiting` step. The row waits
until the sibling resumes and the run is `running` again. An approval can be answered in the meantime,
and the re-claimed executor then reads the answer. A timed wait stays `pending` until its step parks
(#4205), so it fires late. Orphaned agent-task rows wait the same way.

### Results

Re-run with tla2tools 2026.12.16, BFS, `-deadlock`, `-workers 4` (`-workers 12` for
`Probe-join-retry-sweep.cfg`). The `.tla` changed, so no verdict comes from an earlier sync's cache
(76 configs, 4 new; `Long.cfg` not re-run, no verdict this sync).

All 72 earlier configs keep their verdicts, and every one of them that holds keeps its distinct-state
count. F18 and the new `XChild` outcome add no state to them. Counts and trace lengths at a violation
vary with worker scheduling.

All 66 `workflow*.test.ts` files: 1003 pass / 3 skip / 0 fail / 0 `test.failing`, with #4724's cases
in `workflow-wait-recovery` (6 pass) and #4726's in `workflow-wait-event` (8 pass). The first run, next
to TLC on a busy machine, had one failure: `workflow-notify-slack-ready` took 3.5 s where the test
allows 200 ms. The file passed in three runs on its own; the count above is with that re-run.

| Config | Result | Distinct states | Trace |
|---|---|---|---|
| `Probe-port-crash.cfg` (new) | holds | 12,635 | - |
| `Probe-port-crash-control.cfg` (new) | `AtMostOneExecuting` violated (F18 off: the second request) | 1,002 | 20 |
| `Probe-port-crash-decision.cfg` (new) | holds | 33,738 | - |
| `Probe-port-crash-fanout.cfg` (new) | holds | 796,071 | - |
| `Workflows.cfg` | `JoinWaitsForBranches` violated (CX20) | 199,559 | 28 |
| `Probe-crash-fanout.cfg` | `CompletedRunRouted` violated (CX21) | 1,071 | 18 |
| `Probe-check-halt-retry.cfg` | `CompletedRunReachedEnd` violated (CX22) | 8,915 | 31 |
| `Probe-child-run-unreadable.cfg` | `TerminalNeverFails` violated (CX14) | 1,237 | 18 |
| `Probe-replay-unreadable.cfg` | `TerminalNeverFails` violated (CX14) | 1,229 | 19 |
| `Probe-join-retry-user.cfg` / control | CX20 window / found | 1,632,296 / 1,154,157 | 33 / 32 |
| `Probe-join-retry-sweep.cfg` | holds | 156,259,430 | - |
| `Cal-*`, `Ctl-*`, `Fix-CX*` and every other `Probe-*` config | verdict and holding count as in the earlier tables | - | - |
