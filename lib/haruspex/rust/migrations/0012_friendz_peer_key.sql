-- rebuild friendz with stable peer-key identity and transport-only iroh data
-- unresolved rows retain their exact legacy text without inferred cryptography
-- legacy compatibility assumption: exact 64-byte lowercase hex iroh-form ids are encoded as ed25519-v1 keys
-- key resolution represents the key representation only, not identity proof, authorization or possession
-- normal authentication and authorization continue to apply
-- remove the legacy snapshot after all rows are copied

ALTER TABLE friendz RENAME TO friendz_legacy_0012;
DROP INDEX idx_friendz_status;
DROP INDEX idx_friendz_updated_at;

CREATE TABLE friendz (
  record_id TEXT PRIMARY KEY,
  peer_key TEXT,
  peer_key_status TEXT NOT NULL
    CHECK (peer_key_status IN ('resolved', 'unresolved')),
  iroh_node_id TEXT,
  status TEXT NOT NULL,
  direction TEXT NOT NULL,
  alias TEXT,
  group_name TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  v INTEGER NOT NULL DEFAULT 1,
  ext TEXT NOT NULL DEFAULT '{}',
  extra TEXT NOT NULL DEFAULT '{}',
  CHECK (
    (peer_key_status = 'resolved' AND peer_key IS NOT NULL)
    OR
    (peer_key_status = 'unresolved' AND peer_key IS NULL)
  )
);

CREATE UNIQUE INDEX idx_friendz_peer_key
  ON friendz(peer_key) WHERE peer_key IS NOT NULL;
CREATE UNIQUE INDEX idx_friendz_iroh_node_id
  ON friendz(iroh_node_id) WHERE iroh_node_id IS NOT NULL;
CREATE INDEX idx_friendz_status ON friendz(status);
CREATE INDEX idx_friendz_peer_key_status ON friendz(peer_key_status);
CREATE INDEX idx_friendz_updated_at ON friendz(updated_at);

INSERT INTO friendz (
  record_id, peer_key, peer_key_status, iroh_node_id,
  status, direction, alias, group_name, created_at, updated_at,
  rev, deleted_at, v, ext, extra
)
SELECT
  'legacy:' || lower(hex(CAST(node_id AS BLOB))),
  CASE
    WHEN typeof(node_id) = 'text'
      AND length(node_id) = 64
      AND instr(node_id, char(0)) = 0
      AND node_id NOT GLOB '*[^0-9a-f]*'
    THEN 'ed25519-v1:' || node_id
    ELSE NULL
  END,
  CASE
    WHEN typeof(node_id) = 'text'
      AND length(node_id) = 64
      AND instr(node_id, char(0)) = 0
      AND node_id NOT GLOB '*[^0-9a-f]*'
    THEN 'resolved'
    ELSE 'unresolved'
  END,
  node_id,
  status, direction, alias, group_name, created_at, updated_at,
  rev, deleted_at, v, ext, extra
FROM friendz_legacy_0012;

DROP TABLE friendz_legacy_0012;
