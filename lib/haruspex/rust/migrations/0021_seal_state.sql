-- keep each device's sealed thread state: one opaque snapshot per device, replaced after every
-- change. the snapshot holds private keys, so the store writes it with secure_delete on: a
-- replaced snapshot must not survive in the file, or forward secrecy would not survive a restart.
CREATE TABLE seal_state (
    device TEXT PRIMARY KEY NOT NULL,
    state BLOB NOT NULL,
    updated_at INTEGER NOT NULL
);
