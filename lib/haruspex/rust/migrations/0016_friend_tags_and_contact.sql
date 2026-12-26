-- friend edges gain local tags, the card the friend sent about itself and a last-seen time,
-- and lose the single group name.
--
-- tags is a json array of at most 16 normalized names; a non-blank group name becomes the one
-- tag it was (trimmed and cut to 32 characters). a group name with an ascii control character
-- inside its trimmed text is not carried over. the friend edge json kept in social_records is
-- rewritten the same way. the group name column is dropped in place: migrations run inside a
-- transaction, so the table is not rebuilt.

ALTER TABLE friendz ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
ALTER TABLE friendz ADD COLUMN card TEXT;
ALTER TABLE friendz ADD COLUMN last_seen_at INTEGER;

UPDATE friendz
SET tags = json_array(
  trim(substr(trim(group_name, char(32, 9, 10, 11, 12, 13)), 1, 32), char(32, 9, 10, 11, 12, 13))
)
WHERE typeof(group_name) = 'text'
  AND trim(group_name, char(32, 9, 10, 11, 12, 13)) <> ''
  AND trim(group_name, char(32, 9, 10, 11, 12, 13))
    NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*');

ALTER TABLE friendz DROP COLUMN group_name;

UPDATE social_records
SET record_json = json_set(
  json_remove(record_json, '$.group_name'),
  '$.tags',
  json(
    CASE
      WHEN json_type(record_json, '$.group_name') = 'text'
        AND trim(json_extract(record_json, '$.group_name'), char(32, 9, 10, 11, 12, 13)) <> ''
        AND trim(json_extract(record_json, '$.group_name'), char(32, 9, 10, 11, 12, 13))
          NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*')
      THEN json_array(
        trim(
          substr(trim(json_extract(record_json, '$.group_name'), char(32, 9, 10, 11, 12, 13)), 1, 32),
          char(32, 9, 10, 11, 12, 13)
        )
      )
      ELSE json_array()
    END
  ),
  '$.card', NULL,
  '$.last_seen_at', NULL
)
WHERE record_kind = 'friend_edge'
  AND CASE
    WHEN json_valid(record_json) THEN json_type(record_json, '$.tags') IS NULL
    ELSE 0
  END;
