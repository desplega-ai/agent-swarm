-- When the provider stops accepting a key, as an ISO timestamp. Set for a key
-- minted by a browser sign-in (Grok Build, 90 days). NULL when no expiry is known.
ALTER TABLE api_key_status ADD COLUMN expiresAt TEXT;
