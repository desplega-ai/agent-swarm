# Goal Driver

Goals lane. Each run calls the `goal-tick` script once over the Goals app: it runs the check of every active, cooldown or holding goal that is due, settles the work tasks of the last iteration, and dispatches the next one. When a goal stops (out of tries or budget, stuck, a gated step, a manual check) it asks a person.

The `goal-driver-10min` schedule starts a run every 10 minutes. Both seed **off**: enable the workflow, `goal-ask` and the schedule.

The Goals app seeds with them, empty: the `goal`, `goal_event` and `hitl` tables the scripts read and write, the board, the goal page and the needs-a-human tab. `appId` defaults to it. It has no rows and no sync source, so it creates nothing and runs nothing until a goal is added and the lane is on. A new goal starts paused unless it is created with `start`. If an app named Goals already exists, the seeder leaves it alone and creates no second one: point `appId` at yours.

The app's buttons run `goal-actions` and `goal-tick` as the script's owning agent. The seeded scripts are global and have no owner, so the seeded buttons run as the lead (`runAs: "lead"`) and need a registered lead. An agent can also create and answer goals by running `goal-actions` with `lane.appId` (its `script-run`). As a button, a script takes the app id from the app and ignores any `lane` in the button input, so a button never turns on `checkScripts` or `sqlChecks`; `goal-tick` reads only `goalId` and `force` from a button.

How a person is asked:

- With `personUserId` set, every wait becomes a one-click approval request through the `goal-ask` workflow. Set the same two ids in `goal-ask`'s own inputs (`approverUserId`, `slackTarget`): its card goes to that Slack DM, and with `approverUserId` empty the question goes out as a plain DM.
- Without `personUserId`, the question goes out as a plain bot DM to `dmUserId`.
- Without `dmUserId`, questions stay on the goal page in the app.

A goal created from a Slack thread also gets its status updates in that thread.

Inputs:

| Input | Default | Effect |
| --- | --- | --- |
| `appId` | the seeded Goals app | The Goals app holding the `goal`, `goal_event` and `hitl` rows. Empty makes each run a no-op that returns `lane.appId missing`. |
| `appUrl` | empty | Dashboard base URL for links in Slack messages and requests. Empty = no links; messages name the goal page and Approval requests instead. |
| `dmUserId` | empty | Slack user id that gets the questions in a bot DM (needs the `SLACK_BOT_TOKEN` config). Empty = no DM. |
| `personUserId` | empty | Swarm user id that answers one-click requests. Empty = plain DMs, no request. |
| `agentFsLiveUrl`, `agentFsOrgId`, `agentFsDriveId` | empty | Where file oracles live. Empty = inline oracles only. |
| `checkScripts` | empty | Check scripts a goal may run besides `goal-check-*`, comma-separated. Checks run as this workflow's agent (the lead on the seeded schedule), and any app user can write a goal row, so a goal can only pick from this list. |
| `sqlChecks` | `off` | `on` allows `checkKind: sql` goals (one `SELECT` run with this workflow's database access). |
| `dryRun` | `off` | `on` writes, dispatches and posts nothing, and returns what it would do. |

```json
{
  "name": "goal-driver",
  "description": "Goals lane: one goal-tick run over the Goals app. Seeded off.",
  "enabled": false,
  "input": {
    "appId": "b5fc52e0-6ac0-4b05-837f-44a91b43ec49",
    "appUrl": "",
    "dmUserId": "",
    "personUserId": "",
    "agentFsLiveUrl": "",
    "agentFsOrgId": "",
    "agentFsDriveId": "",
    "checkScripts": "",
    "sqlChecks": "off",
    "dryRun": "off"
  },
  "nodes": [
    {
      "id": "tick",
      "type": "swarm-script",
      "label": "goal-tick",
      "config": {
        "scriptName": "goal-tick",
        "scope": "global",
        "timeoutMs": 240000,
        "args": {
          "dryRun": "{{input.dryRun}}",
          "lane": {
            "appId": "{{input.appId}}",
            "appUrl": "{{input.appUrl}}",
            "dmUserId": "{{input.dmUserId}}",
            "personUserId": "{{input.personUserId}}",
            "agentFsLiveUrl": "{{input.agentFsLiveUrl}}",
            "agentFsOrgId": "{{input.agentFsOrgId}}",
            "agentFsDriveId": "{{input.agentFsDriveId}}",
            "checkScripts": "{{input.checkScripts}}",
            "sqlChecks": "{{input.sqlChecks}}"
          }
        }
      }
    }
  ],
  "onNodeFailure": "fail"
}
```
