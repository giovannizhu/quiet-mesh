CREATE UNIQUE INDEX IF NOT EXISTS networks_grant_hash_unique
ON networks(grant_hash)
WHERE grant_hash IS NOT NULL;
