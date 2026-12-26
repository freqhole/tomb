-- keep verified profile pictures by content hash, separately from the profile records.
-- pictures can be removed when no current local or friend profile references them.
CREATE TABLE peer_avatars (
    hash TEXT PRIMARY KEY NOT NULL,
    data TEXT NOT NULL
);
