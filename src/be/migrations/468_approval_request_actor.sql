-- Actor provenance for approval requests created by a principal-mode extension.
-- Records extension:<id>@<version> without a foreign key to agents or users, so
-- extensions can cancel only their own requests without a synthetic agent.
ALTER TABLE approval_requests ADD COLUMN createdByAgentId TEXT;
