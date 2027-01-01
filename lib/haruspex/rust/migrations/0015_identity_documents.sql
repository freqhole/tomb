-- add signed identity-document history and heads while preserving every
-- existing identity and device row. legacy identities receive only a
-- pending genesis head; no key or signature is invented.
-- do not block startup when older rows lack an authority chain.

CREATE TABLE identity_documents (
  identity_id TEXT NOT NULL REFERENCES identityz(id) ON DELETE CASCADE,
  rev INTEGER NOT NULL,
  digest TEXT NOT NULL,
  previous TEXT,
  v INTEGER NOT NULL,
  payload TEXT NOT NULL,
  signature TEXT NOT NULL,
  admission TEXT NOT NULL CHECK (
    admission IN (
      'local_owner',
      'contact_introduced',
      'user_confirmed',
      'unadmitted'
    )
  ),
  received_at INTEGER NOT NULL,
  PRIMARY KEY (identity_id, rev, digest)
);

CREATE INDEX idx_identity_documents_identity_rev
  ON identity_documents(identity_id, rev);

CREATE TABLE identity_heads (
  identity_id TEXT PRIMARY KEY REFERENCES identityz(id) ON DELETE CASCADE,
  rev INTEGER NOT NULL,
  digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'pending', 'forked'))
);

INSERT INTO identity_heads (identity_id, rev, digest, status)
SELECT id, 0, '', 'pending'
FROM identityz;
