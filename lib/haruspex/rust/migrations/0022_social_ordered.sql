-- ordered entries: an append-mostly log per (owner, kind, stream), read a page at a time by a
-- time cursor. a chat thread's messages are one stream (kind `chat_message`, stream = thread id).
-- an entry id is unique within its stream; a second write of the same id keeps the first.
CREATE TABLE social_ordered (
    owner_peer_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    stream TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    value_json TEXT NOT NULL,
    PRIMARY KEY (owner_peer_key, kind, stream, entry_id)
);

CREATE INDEX social_ordered_by_time
    ON social_ordered (owner_peer_key, kind, stream, at, entry_id);
