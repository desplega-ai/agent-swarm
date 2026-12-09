-- Store an AES-256-GCM encrypted copy of new and reset page passwords so
-- dashboard admins can view and copy them. Legacy pages keep NULL here and
-- stay bcrypt-only until an admin resets the password.
ALTER TABLE pages ADD COLUMN "passwordEncrypted" text;
