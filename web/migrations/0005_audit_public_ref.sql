-- Registry Audit events gain the Network's Public ref, so a Network owner's timeline can
-- select exactly its own Network's events. `network_ref` keeps only the last four Network
-- ID characters and can collide; the Public ref is random, unique and never changes. It is
-- used only to select rows and is never returned by an audit query.
ALTER TABLE audit_events ADD COLUMN public_ref TEXT;

CREATE INDEX IF NOT EXISTS audit_events_public_ref_created ON audit_events(public_ref, created_at, id);
CREATE INDEX IF NOT EXISTS audit_events_created ON audit_events(created_at, id);

-- Backfill only rows whose Network is unambiguous: exactly one registered Network has that
-- masked ref, no Network with that masked ref was ever deleted, and the event is not older
-- than the Network's registration. Anything else stays unscoped (visible to the Admin only).
UPDATE audit_events
SET public_ref = (
  SELECT n.public_ref FROM networks n
  WHERE '************' || substr(n.network_id, 13, 4) = audit_events.network_ref
)
WHERE public_ref IS NULL
  AND network_ref IS NOT NULL
  AND (
    SELECT count(*) FROM networks n
    WHERE '************' || substr(n.network_id, 13, 4) = audit_events.network_ref
  ) = 1
  AND NOT EXISTS (
    SELECT 1 FROM audit_events deleted
    WHERE deleted.network_ref = audit_events.network_ref AND deleted.action = 'network.deleted'
  )
  AND audit_events.created_at >= (
    SELECT n.created_at FROM networks n
    WHERE '************' || substr(n.network_id, 13, 4) = audit_events.network_ref
  );
