-- relay items, version 2: the key becomes (target, id), so one statement can be held for two
-- targets, and each item gains the seal suite its header names ('none' for a version 1 item)
-- and an optional slot (a put with the same target, kind, slot and handing peer replaces the
-- held item). target is now the wire text of a relay target: a peer key or `locator:<hex>`.
-- byte caps are local policy summed over length(payload), not a column.
-- relay_slots binds a backup slot (kind, locator target) to a write key and the last accepted
-- seq; a binding is deleted with the last item it covers.

CREATE TABLE relay_items_v2 (
  target TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  author TEXT NOT NULL,
  payload BLOB NOT NULL,
  expires_at INTEGER NOT NULL,
  handed_by TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  suite TEXT NOT NULL DEFAULT 'none',
  slot TEXT,
  PRIMARY KEY (target, id)
);

INSERT INTO relay_items_v2 (target, id, kind, author, payload, expires_at, handed_by, received_at)
SELECT target, id, kind, author, payload, expires_at, handed_by, received_at FROM relay_items;

DROP TABLE relay_items;
ALTER TABLE relay_items_v2 RENAME TO relay_items;

CREATE INDEX relay_items_target ON relay_items (target, received_at, id);
CREATE INDEX relay_items_handed_by ON relay_items (handed_by);
CREATE INDEX relay_items_expires_at ON relay_items (expires_at);
CREATE INDEX relay_items_slot ON relay_items (target, kind, slot) WHERE slot IS NOT NULL;

CREATE TABLE relay_slots (
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  write_pub TEXT NOT NULL,
  seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, target)
);
