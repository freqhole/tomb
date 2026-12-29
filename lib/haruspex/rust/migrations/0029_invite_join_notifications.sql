-- notification receipts for admins when someone redeems an app invite.
-- written in the same transaction as the redemption; not an activity log.
-- id: unique receipt id for this redemption.
-- app: the app resource id.
-- redeemer: the redeeming identity's canonical peer key.
-- role: the role granted by the redemption.
-- created_at: the redemption time in unix seconds.
-- recipients: the json list of admin account ids selected at commit.
-- no invite code is ever stored.
-- retention: 30 days and 1000 rows per authority, applied on insert.

CREATE TABLE invite_join_notificationz (
    id TEXT PRIMARY KEY NOT NULL,
    app TEXT NOT NULL,
    redeemer TEXT NOT NULL,
    role TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    recipients TEXT NOT NULL
);
CREATE INDEX invite_join_notificationz_age ON invite_join_notificationz(created_at, id);
