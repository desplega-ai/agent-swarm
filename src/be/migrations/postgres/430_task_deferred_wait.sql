-- What a deferral waits on (an external event with its PR target, or other
-- tasks), kept on the task so it outlives the deferral's schedule: the spent
-- timer and its wait rows are reaped after 30 days. NULL for time-only
-- deferrals. Backfilled from the waits not yet reaped, newest per task.
ALTER TABLE "agent_tasks" ADD COLUMN "deferredWait" jsonb;
UPDATE "agent_tasks" t SET "deferredWait" = (
  SELECT CASE WHEN e."scheduleId" IS NOT NULL
    THEN jsonb_strip_nulls(jsonb_build_object('kind', 'event', 'source', e.source, 'event', e.event,
      'repo', e."matchJson"->'repo', 'number', e."matchJson"->'number'))
    ELSE jsonb_build_object('kind', 'tasks') END
  FROM "scheduled_tasks" s
  LEFT JOIN "deferred_event_waits" e ON e."scheduleId" = s.id
  LEFT JOIN "deferred_task_waits" w ON w."scheduleId" = s.id
  WHERE s."parentTaskId" = t.id
    AND (e."scheduleId" IS NOT NULL OR w."scheduleId" IS NOT NULL)
  ORDER BY s."createdAt" DESC
  LIMIT 1)
WHERE t."deferredAt" IS NOT NULL;
