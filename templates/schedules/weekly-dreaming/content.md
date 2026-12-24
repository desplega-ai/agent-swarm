# Weekly Dreaming Trigger

Trigger the `weekly-dreaming` workflow every Monday at 00:00 UTC. It seeds disabled: set `trackedUserId` and `dmTarget` on the workflow and enable that first. The cron and the timezone are yours to change, and later seeds keep your values.

This is a workflow schedule: each fire starts a `weekly-dreaming` run directly, with no agent task in between. A seeded schedule has no creator, so the run acts as the swarm's lead, resolved when it fires; with no lead the fire fails.

## Schedule

```json
{
  "cron": "0 0 * * 1",
  "timezone": "UTC",
  "enabled": false,
  "targetType": "workflow",
  "workflow": "weekly-dreaming"
}
```
