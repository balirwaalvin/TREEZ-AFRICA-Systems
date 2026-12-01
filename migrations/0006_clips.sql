-- Sealed clips (/clip/): text someone pasted or typed, kept here only as AES-GCM ciphertext.
-- The key is made in the sender's browser and travels in the link's #fragment, which browsers
-- never send to a server, so nothing stored here (or in any log) can turn a clip back into text.
CREATE TABLE clips (
  id          TEXT PRIMARY KEY,                -- 12 random base62 characters, part of the link
  ciphertext  TEXT NOT NULL,                   -- base64url AES-256-GCM output (text + 16-byte tag)
  iv          TEXT NOT NULL,                   -- base64url 12-byte nonce
  key_check   TEXT NOT NULL,                   -- base64url SHA-256 of the key; only key holders get the ciphertext
  fingerprint TEXT NOT NULL,                   -- hex SHA-256 of the ciphertext, shown in place of the text
  burn        INTEGER NOT NULL DEFAULT 0 CHECK (burn IN (0, 1)), -- 1: deleted the first time it's copied
  delete_hash TEXT NOT NULL,                   -- SHA-256 of the sender's delete token
  created_at  TEXT NOT NULL,
  expires_at  INTEGER NOT NULL                 -- unix seconds
);
CREATE INDEX clips_expires_at ON clips (expires_at);
