# Goal Ask

The Slack ask card of the Goals lane. `goal-tick` triggers it with the goal title, one single-select question, the Slack target (`dmUserId` of `goal-driver`) and the approver (`personUserId`). Its human-in-the-loop node creates the approval request and posts the one-click card. `goal-tick` reads the answer from the run on a later tick and applies it.

An unanswered request is rejected after 3 days; `goal-tick` asks once more, then leaves the question on the goal page.

It has no trigger of its own and seeds off with the rest of the lane: enable it together with `goal-driver`. While it is off, `goal-tick` falls back to a plain DM.

```json
{
  "name": "goal-ask",
  "description": "Goals lane: one native approval request per goal wait. goal-tick triggers it; the HITL node posts the one-click card to the Slack target.",
  "enabled": false,
  "triggerSchema": {
    "type": "object",
    "required": ["goalId", "title", "questions", "slackTarget", "approverUserId"],
    "properties": {
      "goalId": { "type": "string" },
      "title": { "type": "string" },
      "questions": { "type": "array" },
      "slackTarget": { "type": "string" },
      "approverUserId": { "type": "string" }
    }
  },
  "nodes": [
    {
      "id": "ask",
      "type": "human-in-the-loop",
      "label": "The person picks one option",
      "config": {
        "title": "{{trigger.title}}",
        "questions": "{{trigger.questions}}",
        "approvers": { "users": ["{{trigger.approverUserId}}"], "policy": "any" },
        "timeout": { "seconds": 259200, "action": "reject" },
        "notifications": [{ "channel": "slack", "target": "{{trigger.slackTarget}}" }]
      }
    }
  ],
  "onNodeFailure": "fail"
}
```
