-- What a deferral waits on (an external event with its PR target, or other
-- tasks), kept on the task so it outlives the deferral's schedule: the spent
-- timer and its wait rows are reaped after 30 days. NULL for time-only
-- deferrals. Backfilled from the waits not yet reaped, newest per task.
ALTER TABLE agent_tasks ADD COLUMN "deferredWait" TEXT;
UPDATE agent_tasks SET "deferredWait" = (
  SELECT CASE WHEN e."scheduleId" IS NOT NULL
    THEN json_object('kind', 'event', 'source', e.source, 'event', e.event,
      'repo', json_extract(e."matchJson", '$.repo'), 'number', json_extract(e."matchJson", '$.number'))
    ELSE json_object('kind', 'tasks') END
  FROM scheduled_tasks s
  LEFT JOIN deferred_event_waits e ON e."scheduleId" = s.id
  LEFT JOIN deferred_task_waits w ON w."scheduleId" = s.id
  WHERE s."parentTaskId" = agent_tasks.id
    AND (e."scheduleId" IS NOT NULL OR w."scheduleId" IS NOT NULL)
  ORDER BY s."createdAt" DESC
  LIMIT 1)
WHERE "deferredAt" IS NOT NULL;
