# Calibration

Before trusting the model on current code, each historical fix below was removed from `Heartbeat.tla` (constant set to `FALSE`, all proposed fixes on so nothing else fires) and TLC had to find the bug the fix closed. Reproduce with `./trace.sh Heartbeat Heartbeat.cfg <KIND> <PROP> <overrides>`.

| # | Historical fix | Guard removed | Property violated | TLC trace |
|---|---|---|---|---|
| C1 | `370d63b1` fix: make task pool claiming atomic to prevent race conditions (#83) | `G_CLAIM_STATUS=FALSE` (`claimTask` loses `AND status='unassigned'`) | `OneRunner` | `ClaimRead(w1) → AutoAssign(w2) → PollStart(w2) → ClaimWrite(w1)`: two workers execute one task. 5 states. |
| C2 | `8ecb7c47` DES-292 idempotency guards on completeTask/failTask (#397); race covered by `9fd0fa37` (#637) | `G_TERMINAL_CAS=FALSE` (supersede/fail/complete lose `AND status NOT IN terminal`) | `TerminalAbsorbing` | `AutoAssign → PollStart → Age → HbRead → Complete → HbWrite`: the heartbeat overwrites a task the worker just completed. This is the exact scenario of the existing test "worker completes between read and supersede". 7 states. |
| C3 | #1668 fix(heartbeat): compare-and-swap stall remediation on observed lastUpdatedAt | `G_STALL_CAS=FALSE` (supersede/fail lose `AND lastUpdatedAt = <observed>`) | `NoLiveKill` | `AutoAssign → PollStart → Age → HbRead → Progress → HbWrite`: a progress write between the candidate read and the supersede is overwritten. 7 states. |
| C4 | #1669 fix(heartbeat): reboot sweep keeps tasks whose session heartbeat is recent | `G_REBOOT_HB_AGE=FALSE` (a pre-boot session heartbeat counts as dead) | `NoLiveKill` | `AutoAssign → PollStart → RegisterSession → ApiCrash → ApiBoot → RebootFail`: a live worker with a registered session is failed at boot. 7 states. Found with `liveKill` restricted to tasks that have a session row, because the shorter no-session trace below hits first; with the guard on, that restricted check passes. |
| C5 | #1670 fix(heartbeat): create the missing resume for a task superseded without one | `G_ORPHAN_REPAIR=FALSE` (no `repairSupersededWithoutResume` sweep) | `SupersededGetsResume` | `ClaimRead → ClaimWrite → WorkerCrash → Age → WorkerRestart → HbRead → HbWrite → ApiCrash → ApiBoot → stutter`: the API dies between supersede and resume, and the task stays superseded with no resume forever. 10 states. With the sweep on, `SupersededGetsResume` and `EventuallyFinished` hold; the safety form `SupersededHasResume` still fails, because the two writes are still not one transaction. |
| C6 | #1973 review P1: boot triage falls back when `gatherSystemStatus` rejects | `G_STATUS_FALLBACK=FALSE` (a rejected status read skips the Lead task) | `BootTriageGate` | `ApiCrash → ApiBoot → BootTriage`: the boot is dirty (the findings read rejects, or the still-offered root task counts as an orphan), but the status read also rejects and no Lead task is created. 4 states. |
| C7 | #2892 fix(workflows): the orphan-resume repair skips a workflow-step cut once its retry is queued | `G_STEP_CUT_FILTER=FALSE` with `WORKFLOW_STEP=TRUE` (`getSupersededTasksWithoutResume` loses `AND failureReason IS NOT 'superseded_workflow_task'`) | `OneActive` | `AutoAssign → PollStart → DrainHandoff → StepRetryQueue → HbRepair → StepRetryTask`: the drain cuts a workflow-step task, the engine queues the step's retry and relabels the detached row `superseded`, the repair sweep takes it for a supersede that lost its resume and creates one, and the retry poller then starts the step's own fresh task. Two tasks run the same work. 7 states. With the filter on, `OneActive` holds for `WORKFLOW_STEP=TRUE MaxGen=1` (14,122,316 distinct states). |
| C8 | #4718 fix: keep an offer in review when its reviewer reports progress | `G_PROGRESS_STATUS=FALSE` (`updateTaskProgress` moves every non-terminal row to `in_progress`, not only a `pending` or `paused` one) | `RunningOwned` | `UnownedProgress`: a progress report on an offer nobody accepted yet starts the task with no owner. 2 states. |

Result: **8 of 8 calibrations found**; the safety ones (C1 to C4, C6 to C8) at the shortest possible depth.

## Timing assumption

`BootTriage` waits for the reboot sweep to finish (`RebootSweepDone`). The code has no such guard: the gate is a 90 s `setTimeout`, and `runRebootSweep` starts on its own 5 s timer, so the order holds only while the sweep finishes within about 85 s. With `TIMER_RACE=TRUE` (sweep on), `BootTriageGate` still holds (16,690,836 distinct states), but `RebootFailReported` fails: `ApiCrash → ApiBoot → BootTriage → RebootFail → RebootRetry → Complete`, 16 states. A boot whose own findings are clean fires the gate, skips the Lead task, and the sweep then fails a task that no triage task reports. Chaining the triage timer to the end of `runRebootSweep` would close it.

## Still open on current code

`NoLiveKill` fails on `Heartbeat.cfg` through `AutoAssign → PollStart → ApiCrash → ApiBoot → RebootFail` (6 states): the task was started before boot and its session row is not registered yet, so the reboot sweep fails it. #1669 left this case unchanged on purpose; `FIX_NO_REBOOT` closes it. Since #3867 the runner registers the session at the claim, before prep, so in the code the window shrinks from the whole prep to the registration round trip; the model has no time, so the trace stands.

`OneActive` fails on `Heartbeat.cfg` since #3951 through `ClaimRead → ClaimWrite → ApiCrash → ApiBoot → RebootFail → Reopen → RebootRetry` (8 states): a Lead or the task's creator reopens a task the reboot sweep failed, and the sweep's retry child runs the same work next to it. A reopen after the retry child exists, or of a task the heartbeat failed because it already had an active child, does the same. `reopenTask` does not look at children, and the reboot retry does not re-read its parent's status. `FIX_REOPEN_CHILD` adds both checks.

## Drift check

| # | Candidate | Model result | Code | Verdict |
|---|---|---|---|---|
| D1 | `acceptTask` checks `offeredTo` in JS only (design doc §1) | With `HYPO_REOFFER=TRUE`: `AcceptRead(w1) → Reject → ReOffer(w2) → AcceptWrite(w1)` violates `AcceptOwnOffer`. With the real action set it holds. | No code path changes `offeredTo` on a task that stays or becomes `offered` again: it is set only at creation, and `reviewing → offered` keeps it. | **Not a bug today** (false positive of the naive model). Adding `AND offeredTo = ?` is still cheap hardening, and the simple design does it. |

## Commands

```bash
F="FIX_NO_REBOOT=TRUE"
./trace.sh Heartbeat Heartbeat.cfg INVARIANT OneRunner G_CLAIM_STATUS=FALSE $F
./trace.sh Heartbeat Heartbeat.cfg PROPERTY TerminalAbsorbing G_TERMINAL_CAS=FALSE $F
./trace.sh Heartbeat Heartbeat.cfg INVARIANT AcceptOwnOffer HYPO_REOFFER=TRUE $F
./trace.sh Heartbeat Heartbeat.cfg INVARIANT NoLiveKill G_STALL_CAS=FALSE $F
# C4 keeps the reboot sweep (no FIX_NO_REBOOT); first change RebootFail's
# liveKill' to `liveKill \/ (LiveNow(t) /\ sess[t] # "none")` in a scratch copy.
./trace.sh Heartbeat Heartbeat.cfg INVARIANT NoLiveKill G_REBOOT_HB_AGE=FALSE
./trace.sh Heartbeat Heartbeat.cfg PROPERTY SupersededGetsResume G_ORPHAN_REPAIR=FALSE $F
./trace.sh Heartbeat Heartbeat.cfg INVARIANT BootTriageGate G_STATUS_FALLBACK=FALSE $F
./trace.sh Heartbeat Heartbeat.cfg INVARIANT OneActive WORKFLOW_STEP=TRUE G_STEP_CUT_FILTER=FALSE $F
./trace.sh Heartbeat Heartbeat.cfg INVARIANT RunningOwned G_PROGRESS_STATUS=FALSE $F
./trace.sh Heartbeat Heartbeat.cfg PROPERTY RebootFailReported TIMER_RACE=TRUE
```
