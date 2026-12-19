-- Sign-in sessions can be ended: a login token carries the user's session_version,
-- and changing or resetting a password bumps it, which signs out every old token.
ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0;
