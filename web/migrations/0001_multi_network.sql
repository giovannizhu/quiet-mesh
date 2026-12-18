PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS networks (
  network_id TEXT PRIMARY KEY CHECK (length(network_id) = 16 AND network_id = lower(network_id)),
  public_ref TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending_claim', 'active', 'disabled')),
  private_label TEXT NOT NULL DEFAULT '',
  config_key_version INTEGER,
  config_nonce TEXT,
  config_ciphertext TEXT,
  password_verifier TEXT,
  password_version INTEGER NOT NULL DEFAULT 1 CHECK (password_version > 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  controller_node_id TEXT,
  managed_subnet TEXT,
  usable_ip_first TEXT,
  usable_ip_last TEXT,
  grant_id TEXT,
  grant_hash TEXT,
  grant_purpose TEXT CHECK (grant_purpose IN ('claim', 'reset', 'rebind')),
  grant_expires_at INTEGER,
  grant_proposed_origin TEXT,
  last_operation_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    status = 'pending_claim' OR (
      config_key_version IS NOT NULL AND config_nonce IS NOT NULL AND config_ciphertext IS NOT NULL
      AND password_verifier IS NOT NULL AND controller_node_id IS NOT NULL
      AND managed_subnet IS NOT NULL AND usable_ip_first IS NOT NULL AND usable_ip_last IS NOT NULL
    )
  ),
  CHECK (
    (grant_id IS NULL AND grant_hash IS NULL AND grant_purpose IS NULL AND grant_expires_at IS NULL)
    OR
    (grant_id IS NOT NULL AND grant_hash IS NOT NULL AND grant_purpose IS NOT NULL AND grant_expires_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS networks_public_status ON networks(status, public_ref);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  network_ref TEXT,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('admin', 'network', 'setup', 'system')),
  action TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS audit_events_network_created ON audit_events(network_ref, created_at);
