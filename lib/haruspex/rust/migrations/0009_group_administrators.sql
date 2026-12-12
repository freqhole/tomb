-- existing groups remain unmanaged until explicitly assigned administrators;
-- membership alone must not become permission to manage a group.
ALTER TABLE membershipz ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0
    CHECK (is_admin IN (0, 1));
