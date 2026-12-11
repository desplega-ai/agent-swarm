# Goal Driver

Goals lane. Each run calls the `goal-tick` script once over the Goals app: it runs the check of every active, cooldown or holding goal that is due, settles the work tasks of the last iteration, and dispatches the next one. When a goal stops (out of tries or budget, stuck, a gated step, a manual check) it asks a person.

The `goal-driver-10min` schedule starts a run every 10 minutes. Both seed **off**: set `appId`, then enable the workflow and the schedule.

How a person is asked:

- With `personUserId` set, every wait becomes a one-click approval request through the `goal-ask` workflow. Its card goes to the `dmUserId` Slack DM.
- Without `personUserId`, the question goes out as a plain bot DM to `dmUserId`.
- Without `dmUserId`, questions stay on the goal page in the app.

A goal created from a Slack thread also gets its status updates in that thread.

Inputs:

| Input | Default | Effect |
| --- | --- | --- |
| `appId` | empty | The Goals app holding the `goal`, `goal_event` and `hitl` rows. Required: empty makes each run a no-op that returns `lane.appId missing`. |
| `appUrl` | empty | Dashboard base URL for links. Empty = `https://app.agent-swarm.dev`. |
| `dmUserId` | empty | Slack user id that gets the questions in a bot DM (needs the `SLACK_BOT_TOKEN` config). Empty = no DM. |
| `personUserId` | empty | Swarm user id that answers one-click requests. Empty = plain DMs, no request. |
| `agentFsLiveUrl`, `agentFsOrgId`, `agentFsDriveId` | empty | Where file oracles live. Empty = inline oracles only. |
| `dryRun` | `off` | `on` writes, dispatches and posts nothing, and returns what it would do. |

```json
{
  "name": "goal-driver",
  "description": "Goals lane: one goal-tick run over the Goals app. Seeded off; set appId first.",
  "enabled": false,
  "input": {
    "appId": "",
    "appUrl": "",
    "dmUserId": "",
    "personUserId": "",
    "agentFsLiveUrl": "",
    "agentFsOrgId": "",
    "agentFsDriveId": "",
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
            "agentFsDriveId": "{{input.agentFsDriveId}}"
          }
        }
      }
    }
  ],
  "onNodeFailure": "fail"
}
```
