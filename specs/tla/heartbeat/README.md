# TLA+ model: heartbeat and task lifecycle

- `Heartbeat.tla` / `Heartbeat.cfg`: the server heartbeat (`src/heartbeat/heartbeat.ts`) and the lifecycle writes it races with, as on `main`, plus the boot-triage gate that decides whether a boot creates a Lead task (#1973) and, behind `RUNTIME_POOLS`, the runtime-pool routing and recovery writes (#2045) and, behind `WORKFLOW_STEP`, the workflow engine's relabel of a superseded step task (#2892, #2932) and its retry of a step whose completed result fails the node's validation (#4404), and the in-place reopen of a failed task (#3951, bounded by `MaxReopens`). `G_*` constants remove historical guards (see `CALIBRATION.md`); `FIX_*` constants switch on proposed fixes.
- `HeartbeatSimple.tla` / `HeartbeatSimple.cfg`: a proposed replacement with two heartbeat actions. Not implemented.
- `ACTIONS.md`: every TLA+ action → file:line and the SQL guard it models.
- `CALIBRATION.md`: historical bugs the model finds when their guard is removed, and one drift case.

## Run

TLC needs Java 21 and `tla2tools.jar` (no root: Temurin JRE tarball + the jar in `$TLC_HOME`).

```bash
export TLC_HOME=/path/with/jre-and-jar
./run-props.sh Heartbeat Heartbeat.cfg                 # current code: invariants share one TLC run, properties another
./run-props.sh Heartbeat Heartbeat.cfg FIX_NO_REBOOT=TRUE
./run-props.sh Heartbeat Heartbeat.cfg RUNTIME_POOLS=TRUE   # runtime pools (#2045); liveness is slow at this size, NTasks=2 finishes in minutes
./run-props.sh Heartbeat Heartbeat.cfg WORKFLOW_STEP=TRUE MaxGen=1   # the root task is a workflow agent-task step (#2892, #2932); MaxGen=1 is the one retry a supersede cut gets, MaxGen=2 does not finish
./run-props.sh Heartbeat Heartbeat.cfg FIX_REOPEN_CHILD=TRUE   # proposed fix for the reopen finding in CALIBRATION.md; MaxReopens=0 gives the model before #3951
./run-props.sh HeartbeatSimple HeartbeatSimple.cfg
./trace.sh Heartbeat Heartbeat.cfg INVARIANT NoLiveKill   # action names of a counterexample
./long-run.sh                                          # larger constants + -simulate
```

`MaxReopens = 1` (#3951) grows the graph about fivefold: 16,776,432 distinct states at `NTasks=2`, against 3,401,408 with `MaxReopens=0` (both with the cross-harness pool resume of #4018). At the cfg's `NTasks = 3` the check does not finish on a shared host, so run it at `NTasks=2`, or with `MaxReopens=0` for the rest of the model.

Worker and memory defaults live in `tlc.sh`, with regression coverage in `test-tlc.sh`. At these defaults, three concurrent runs budget 30 GiB for heap and direct memory. Allow additional capacity for JVM and native overhead. These caps do not limit total process RSS.

Set `TLC_WORKERS` to override worker count (for example `TLC_WORKERS=2`). Override `TLC_HEAP` and `TLC_DIRECT_MEMORY` only with sufficient host capacity. Larger models may exhaust the default memory budget.

Run `bash ./test-tlc.sh` to check the launcher's caps and argument forwarding without starting Java.

`run-props.sh` checks every configured invariant and property, with one result line per check. Set `TLC_SPLIT=1` for separate TLC runs.

Set `TLC_CACHE_DIR` to persist verdicts between runs. Input hashes invalidate entries. A cache hit prints `cached`. TLC errors never enter the cache. Run `bash ./test-run-props.sh` to check grouping and cache behavior with a stub TLC.

A green run proves the model, not the code. When a file named in `ACTIONS.md` changes, re-check that its row is still true.
