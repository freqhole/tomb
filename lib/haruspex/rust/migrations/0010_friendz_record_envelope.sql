-- record envelope and unknown-data columns for friend edges (see the record module).
ALTER TABLE friendz ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE friendz ADD COLUMN deleted_at INTEGER;
ALTER TABLE friendz ADD COLUMN v INTEGER NOT NULL DEFAULT 1;
ALTER TABLE friendz ADD COLUMN ext TEXT NOT NULL DEFAULT '{}';
ALTER TABLE friendz ADD COLUMN extra TEXT NOT NULL DEFAULT '{}';
CREATE INDEX idx_friendz_updated_at ON friendz(updated_at);
