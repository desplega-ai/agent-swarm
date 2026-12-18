-- Chat relay: post the hitl-follow-up answer (see the SQLite copy for why).
-- Only the trigger functions change; the triggers keep pointing at them.

CREATE OR REPLACE FUNCTION enqueue_chat_relay_after_terminal_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('completed', 'failed', 'cancelled')
    AND NEW."contextKey" LIKE 'task:chat-sdk:%'
    AND (
      NEW.source = 'chat'
      OR (NEW.source = 'system' AND NEW."taskType" IN ('follow-up', 'hitl-follow-up'))
      OR (
        NEW.source = 'schedule'
        AND NEW."taskType" = 'deferred'
        AND EXISTS (
          SELECT 1 FROM agent_tasks parent
          WHERE parent.id = NEW."parentTaskId"
            AND parent."agentId" = NEW."agentId"
            AND parent."contextKey" = NEW."contextKey"
        )
      )
      OR (
        NEW.source = 'system'
        AND NEW."taskType" = 'resume'
        AND EXISTS (SELECT 1 FROM agents WHERE agents.id = NEW."agentId" AND agents."isLead" = true)
      )
    ) THEN
    INSERT INTO chat_relay_obligations (task_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION enqueue_chat_relay_after_terminal_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status NOT IN ('completed', 'failed', 'cancelled', 'superseded')
    AND NEW.status IN ('completed', 'failed', 'cancelled')
    AND NEW."contextKey" LIKE 'task:chat-sdk:%'
    AND (
      NEW.source = 'chat'
      OR (NEW.source = 'system' AND NEW."taskType" IN ('follow-up', 'hitl-follow-up'))
      OR (
        NEW.source = 'schedule'
        AND NEW."taskType" = 'deferred'
        AND EXISTS (
          SELECT 1 FROM agent_tasks parent
          WHERE parent.id = NEW."parentTaskId"
            AND parent."agentId" = NEW."agentId"
            AND parent."contextKey" = NEW."contextKey"
        )
      )
      OR (
        NEW.source = 'system'
        AND NEW."taskType" = 'resume'
        AND EXISTS (SELECT 1 FROM agents WHERE agents.id = NEW."agentId" AND agents."isLead" = true)
      )
    ) THEN
    INSERT INTO chat_relay_obligations (task_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
