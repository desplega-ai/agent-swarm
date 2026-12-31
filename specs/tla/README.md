# TLA+ models of our scheduler and retry loops

Agent Swarm is the open-source, self-hosted AI-native company operating system built by Desplega Labs. This repo holds the TLA+ models we run on the parts hardest to test: the server heartbeat and the workflow engine, and the retries and races around them.

Model checking has paid for itself. TLA+ found race conditions in our own code. The first 10, 3 heartbeat bugs and 7 workflow races, are each pinned by a regression test and closed by a fix pull request. Other counterexamples, including the ones still open, are in [`heartbeat/CALIBRATION.md`](heartbeat/CALIBRATION.md) and [`workflows/FINDINGS.md`](workflows/FINDINGS.md).

## What is modelled

- [`heartbeat/`](heartbeat/): the heartbeat and the task lifecycle writes it races with, including the in-place reopen of a failed task and the step retry when a completed result fails its node validation.
- [`workflows/`](workflows/): the workflow engine, step retries, child runs, joins and cancellation.

Each folder carries `ACTIONS.md`, mapping every TLA+ action to a file and line and to the SQL guard it models, and `CALIBRATION.md`, listing the historical bugs the model rediscovers when that guard is removed.

## Run it

TLC needs Java 21 and `tla2tools.jar`. The heartbeat scripts read both from `$TLC_HOME`: Java at `jre/bin/java`, and the jar next to `jre/`. From `specs/tla/heartbeat/`:

```bash
export TLC_HOME=/path/with/jre-and-jar
./run-props.sh Heartbeat Heartbeat.cfg NTasks=2 MaxReopens=0   # every invariant and property
./trace.sh Heartbeat Heartbeat.cfg INVARIANT NoLiveKill        # action names of a counterexample
```

`NTasks=2 MaxReopens=0` keeps the state graph small. See [`heartbeat/README.md`](heartbeat/README.md) for the full-size run and the other options.

`specs/tla/workflows/` has no runner script of its own. Its configs live in that folder: `Workflows.cfg` for current code, and the `Cal-*.cfg` set for calibration. From `specs/tla/workflows/`:

```bash
java -cp /path/to/tla2tools.jar tlc2.TLC -workers auto -config Cal-bf12ab53.cfg Workflows.tla           # finds the old bug
java -cp /path/to/tla2tools.jar tlc2.TLC -workers auto -config Cal-bf12ab53-control.cfg Workflows.tla   # guard on: no error
```

Not every run is green. `Heartbeat.cfg` and `Workflows.cfg` model current code, and TLC still reports the open counterexamples there.

## What a green run proves

A green run proves the model, not the code. When a file named in `ACTIONS.md` changes, re-check that its row is still true.

## Why publish this

So other people can run the models and argue with them, and a known race is not rediscovered somewhere else.

Source project: https://github.com/desplega-ai/agent-swarm
