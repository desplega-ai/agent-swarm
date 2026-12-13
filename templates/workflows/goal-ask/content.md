# Goal Ask

The Slack ask card of the Goals lane. `goal-tick` triggers it with the goal title and one single-select question. Its human-in-the-loop node creates the approval request and posts the one-click card. `goal-tick` reads the answer from the run on a later tick and applies it.

An unanswered request is rejected after 3 days; `goal-tick` asks once more, then leaves the question on the goal page.

The approver and the Slack target are this workflow's own inputs, set by an operator, never trigger data: a caller that triggers `goal-ask` cannot pick who gets the card or who answers it.

| Input | Default | Meaning |
|---|---|---|
| `approverUserId` | empty | Swarm user id that answers the request (same value as `personUserId` of `goal-driver`). Empty = `goal-tick` sends a plain DM instead. |
| `slackTarget` | empty | Slack user id that gets the card in a bot DM (same value as `dmUserId` of `goal-driver`). Empty = the request is on the dashboard only. |

It has no trigger of its own and seeds off with the rest of the lane: enable it together with `goal-driver`. While it is off, `goal-tick` falls back to a plain DM.

```json
{
  "name": "goal-ask",
  "description": "Goals lane: one native approval request per goal wait. goal-tick triggers it; the HITL node posts the one-click card to the Slack target.",
  "enabled": false,
  "triggerSchema": {
    "type": "object",
    "required": ["goalId", "title", "questions"],
    "properties": {
      "goalId": { "type": "string" },
      "title": { "type": "string" },
      "questions": { "type": "array" }
    }
  },
  "input": {
    "approverUserId": "",
    "slackTarget": ""
  },
  "nodes": [
    {
      "id": "ask",
      "type": "human-in-the-loop",
      "label": "The person picks one option",
      "config": {
        "title": "{{trigger.title}}",
        "questions": "{{trigger.questions}}",
        "approvers": { "users": ["{{input.approverUserId}}"], "policy": "any" },
        "timeout": { "seconds": 259200, "action": "reject" },
        "notifications": [{ "channel": "slack", "target": "{{input.slackTarget}}" }]
      }
    }
  ],
  "onNodeFailure": "fail"
}
```
