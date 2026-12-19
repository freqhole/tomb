ALTER TABLE knockz ADD COLUMN deleted_at INTEGER;

DROP INDEX idx_knockz_active_dedup;
CREATE UNIQUE INDEX idx_knockz_active_dedup
  ON knockz(node_id, scope_key)
  WHERE status = 'pending' AND deleted_at IS NULL;

CREATE TABLE knock_decision_journalz (
  knock_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('ready', 'not_started', 'may_have_started', 'finalized')),
  claim_id TEXT UNIQUE,
  claim_json TEXT,
  CHECK (
    (state = 'ready' AND claim_id IS NULL AND claim_json IS NULL)
    OR (state IN ('not_started', 'may_have_started') AND claim_id IS NOT NULL AND claim_json IS NOT NULL)
    OR (state = 'finalized' AND ((claim_id IS NULL AND claim_json IS NULL) OR (claim_id IS NOT NULL AND claim_json IS NOT NULL)))
  )
);
