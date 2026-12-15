ALTER TABLE extension_assets ADD COLUMN state TEXT NOT NULL DEFAULT 'managed';
ALTER TABLE extension_identity_retirements ADD COLUMN "defaultCreationEvidence" TEXT NOT NULL DEFAULT '[]';
