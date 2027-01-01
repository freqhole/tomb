-- relay items: opaque signed items a peer holds for a target that is offline, handed over when
-- the target reconnects. the payload is the author's signed statement, unread by the relay.
-- id is hex(blake3(kind, 0x00, payload)), so a statement is held once. caps (count per handing
-- peer, per target, in total) are local policy checked by the store, not columns.

CREATE TABLE relay_items (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  author TEXT NOT NULL,
  payload BLOB NOT NULL,
  expires_at INTEGER NOT NULL,
  handed_by TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE INDEX relay_items_target ON relay_items (target, received_at, id);
CREATE INDEX relay_items_handed_by ON relay_items (handed_by);
CREATE INDEX relay_items_expires_at ON relay_items (expires_at);
