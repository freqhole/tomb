-- retain write-key bindings after retracts so consumed sequences cannot be replayed.
-- expire each tombstone with the retention deadline of the held slot item.

ALTER TABLE relay_slots
ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;

UPDATE relay_slots
SET expires_at = COALESCE(
  (SELECT MAX(expires_at)
   FROM relay_items
   WHERE relay_items.target = relay_slots.target
     AND relay_items.kind = relay_slots.kind),
  0
);

CREATE INDEX relay_slots_expires_at ON relay_slots (expires_at);
