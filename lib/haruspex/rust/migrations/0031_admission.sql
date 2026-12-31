-- sealed join and access requests.
--
-- admission_ledger: one outcome per signed request at this authority, keyed on the app, the
-- applicant identity, the operation and the applicant's request id (the signing device is not
-- part of the key). fingerprint is the signed request without its device; a different request
-- under the same key is refused. full_text is 1 once a copy carried the whole text. outcome is
-- the saved answer, reused for every later copy after a current-access recheck. rows are kept
-- past deadline_ms for the replay window.
--
-- admission_host_keys: this authority's sealing keys per hosted app, one generation current at
-- a time, with the one relay hub it delegates holding to. a host move or rotation retires the
-- row; a retired key never opens a held copy again. the private key is written with
-- secure_delete on, like seal_state.
--
-- relay_items gains the app scope and the resolved applicant of a held request copy, so the
-- hub can count live copies per app and per applicant; both are null for every other kind.

CREATE TABLE admission_ledger (
  app TEXT NOT NULL,
  applicant TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('knock', 'redeem')),
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  full_text INTEGER NOT NULL CHECK (full_text IN (0, 1)),
  outcome TEXT NOT NULL,
  deadline_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (app, applicant, op, request_id)
);

CREATE INDEX admission_ledger_deadline ON admission_ledger (deadline_ms);

CREATE TABLE admission_host_keys (
  app TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  suite TEXT NOT NULL,
  public_key BLOB NOT NULL,
  private_key BLOB NOT NULL,
  relay_app TEXT,
  relay_key TEXT,
  created_at_ms INTEGER NOT NULL,
  valid_until_ms INTEGER NOT NULL,
  retired_at_ms INTEGER,
  PRIMARY KEY (app, generation)
);

CREATE UNIQUE INDEX admission_host_keys_current ON admission_host_keys (app)
  WHERE retired_at_ms IS NULL;

ALTER TABLE relay_items ADD COLUMN admission_app TEXT;
ALTER TABLE relay_items ADD COLUMN admission_applicant TEXT;

CREATE INDEX relay_items_admission ON relay_items (admission_app, admission_applicant)
  WHERE admission_app IS NOT NULL;
