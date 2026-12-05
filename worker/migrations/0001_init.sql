-- Passkeys of the single owner and small auth state (recovery code hash).
CREATE TABLE credentials (
  id           TEXT PRIMARY KEY,   -- base64url credential id
  public_key   TEXT NOT NULL,      -- base64url COSE public key
  counter      INTEGER NOT NULL,
  transports   TEXT,               -- JSON array
  created_at   TEXT NOT NULL,
  last_used_at TEXT
);
CREATE TABLE auth_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
