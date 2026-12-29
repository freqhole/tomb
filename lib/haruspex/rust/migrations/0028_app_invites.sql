-- app-resource invites. `resource` is the `kind:id` an app-membership code admits to and
-- `recipient` the canonical identity key a bound code is for. both are null on every hub
-- invite and account-link code, so existing rows keep their meaning. `link_expires_at`
-- remains the expiry for every code type.
ALTER TABLE invite_codez ADD COLUMN resource TEXT;
ALTER TABLE invite_codez ADD COLUMN recipient TEXT;
CREATE INDEX idx_invite_codez_resource ON invite_codez(resource);
