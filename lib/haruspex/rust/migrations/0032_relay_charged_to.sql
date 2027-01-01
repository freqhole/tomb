-- a put a linked device hands over for its person is held under that person's role, and
-- the per-peer caps count it against the person: charged_to names them. null for every other
-- item, which counts against handed_by.

ALTER TABLE relay_items ADD COLUMN charged_to TEXT;
