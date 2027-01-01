-- stores versioned, opaque social records and their claim and rate state.
-- the generic schema preserves unknown record kinds and unknown payload fields
-- without mixing friend edge records or knock journal rows into the social store.

CREATE TABLE IF NOT EXISTS social_records (
    owner_peer_key TEXT NOT NULL,
    record_kind TEXT NOT NULL,
    record_id TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    v INTEGER NOT NULL DEFAULT 1,
    record_json TEXT NOT NULL,
    PRIMARY KEY (owner_peer_key, record_kind, record_id)
);

CREATE INDEX IF NOT EXISTS social_records_owner_kind_updated_idx
    ON social_records(owner_peer_key, record_kind, updated_at);

CREATE TABLE IF NOT EXISTS social_rate_windows (
    owner_peer_key TEXT NOT NULL,
    peer_key TEXT NOT NULL,
    attempts_json TEXT NOT NULL,
    PRIMARY KEY (owner_peer_key, peer_key)
);

CREATE TABLE IF NOT EXISTS social_claims (
    owner_peer_key TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    target TEXT NOT NULL,
    decision TEXT NOT NULL,
    decided_at INTEGER NOT NULL,
    decision_json TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (owner_peer_key, claim_id),
    UNIQUE (owner_peer_key, target)
);
