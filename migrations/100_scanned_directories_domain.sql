ALTER TABLE scanned_directories
ADD COLUMN domain TEXT NOT NULL DEFAULT 'both'
CHECK (domain IN ('both', 'music', 'video'));
