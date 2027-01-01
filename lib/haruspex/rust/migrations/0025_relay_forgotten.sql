-- devices that signed a relay-forget: the relay dropped what it held for them and refuses new
-- device-addressed items. a row is kept for good, since a device key is never reused.

CREATE TABLE relay_forgotten (
  device TEXT PRIMARY KEY NOT NULL
) WITHOUT ROWID;
