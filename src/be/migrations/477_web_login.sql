-- Local web login records are separate from user profiles and integrations.
CREATE TABLE web_login_credentials (
  "userId" TEXT NOT NULL PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  "passwordHash" TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE web_login_bootstrap (
  id TEXT NOT NULL PRIMARY KEY
) WITHOUT ROWID;
