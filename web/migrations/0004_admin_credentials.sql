-- Docker deployment first run: when ADMIN_PASSWORD_HASH is not set, the Admin password
-- verifier lives here. It is chosen through a one-time Admin Setup link whose token is
-- stored only as a SHA-256 hash. The Cloudflare deployment sets ADMIN_PASSWORD_HASH and
-- never reads this table.
CREATE TABLE IF NOT EXISTS admin_credentials (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_verifier TEXT,
  setup_hash TEXT,
  setup_expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  CHECK ((setup_hash IS NULL) = (setup_expires_at IS NULL)),
  CHECK (password_verifier IS NULL OR setup_hash IS NULL)
);
