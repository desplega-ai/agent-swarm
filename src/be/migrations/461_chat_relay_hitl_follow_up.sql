-- Chat relay: post the hitl-follow-up answer (see 235_chat_relay_defer.sql).
--
-- An agent's `request-human-input` resolves into a `hitl-follow-up` task
-- (source 'system') on the asking task's chat contextKey. The relay triggers
-- only took `taskType = 'follow-up'`, so the agent's answer after a Telegram
-- approval click never got an obligation and was dropped without a log. Slack
-- posts the same follow-up in its thread; Chat SDK threads now do too.

DROP TRIGGER IF EXISTS enqueue_chat_relay_after_terminal_update;
DROP TRIGGER IF EXISTS enqueue_chat_relay_after_terminal_insert;

CREATE TRIGGER enqueue_chat_relay_after_terminal_update
AFTER UPDATE OF status ON agent_tasks
WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled', 'superseded')
  AND NEW.status IN ('completed', 'failed', 'cancelled')
  AND NEW.contextKey GLOB 'task:chat-sdk:*'
  AND (
    NEW.source = 'chat'
    OR (NEW.source = 'system' AND NEW.taskType IN ('follow-up', 'hitl-follow-up'))
    OR (
      NEW.source = 'schedule'
      AND NEW.taskType = 'deferred'
      AND EXISTS (
        SELECT 1 FROM agent_tasks parent
        WHERE parent.id = NEW.parentTaskId
          AND parent.agentId = NEW.agentId
          AND parent.contextKey = NEW.contextKey
      )
    )
    OR (
      NEW.source = 'system'
      AND NEW.taskType = 'resume'
      AND EXISTS (SELECT 1 FROM agents WHERE agents.id = NEW.agentId AND agents.isLead = 1)
    )
  )
BEGIN
  INSERT OR IGNORE INTO chat_relay_obligations (task_id)
  VALUES (NEW.id);
END;

CREATE TRIGGER enqueue_chat_relay_after_terminal_insert
AFTER INSERT ON agent_tasks
WHEN NEW.status IN ('completed', 'failed', 'cancelled')
  AND NEW.contextKey GLOB 'task:chat-sdk:*'
  AND (
    NEW.source = 'chat'
    OR (NEW.source = 'system' AND NEW.taskType IN ('follow-up', 'hitl-follow-up'))
    OR (
      NEW.source = 'schedule'
      AND NEW.taskType = 'deferred'
      AND EXISTS (
        SELECT 1 FROM agent_tasks parent
        WHERE parent.id = NEW.parentTaskId
          AND parent.agentId = NEW.agentId
          AND parent.contextKey = NEW.contextKey
      )
    )
    OR (
      NEW.source = 'system'
      AND NEW.taskType = 'resume'
      AND EXISTS (SELECT 1 FROM agents WHERE agents.id = NEW.agentId AND agents.isLead = 1)
    )
  )
BEGIN
  INSERT OR IGNORE INTO chat_relay_obligations (task_id)
  VALUES (NEW.id);
END;
