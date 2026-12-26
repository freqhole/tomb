-- persist signed device operations independently of account and transport rows.
-- the authority set is replayed from these operations, not stored separately.

CREATE TABLE device_ops (
  id TEXT PRIMARY KEY NOT NULL,
  identity TEXT NOT NULL,
  op TEXT NOT NULL
);

CREATE INDEX idx_device_ops_identity_id ON device_ops (identity, id);
