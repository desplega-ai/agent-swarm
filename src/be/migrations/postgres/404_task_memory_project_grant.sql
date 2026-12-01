-- Each grant names the agent admitted to this project at task creation.
-- A release or reassignment never transfers that grant to another agent.
ALTER TABLE agent_tasks ADD COLUMN "memoryProjectId" TEXT;
ALTER TABLE agent_tasks ADD COLUMN "memoryProjectAgentId" TEXT;
