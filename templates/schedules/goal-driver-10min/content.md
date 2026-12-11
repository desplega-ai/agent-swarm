# Goal Driver Trigger

Trigger the `goal-driver` workflow every 10 minutes, directly as a workflow schedule. A seeded schedule has no creator, so the run acts as the swarm's lead, resolved when it fires.

It seeds off with the rest of the Goals lane: set the workflow's `appId` input, enable `goal-driver` and `goal-ask`, then this schedule.

## Schedule

```json
{
  "cron": "*/10 * * * *",
  "timezone": "UTC",
  "enabled": false,
  "targetType": "workflow",
  "workflow": "goal-driver"
}
```
