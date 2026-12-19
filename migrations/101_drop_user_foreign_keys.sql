-- migration 101: remove the foreign keys that point at user_accountz.
--
-- accounts are moving out of grimoire.db into haruspex, which lives in a
-- separate database file, so media tables can no longer declare a foreign key
-- to an account row. this only drops the constraint: every row, id and
-- non-account foreign key is copied unchanged. user ids are rewritten later,
-- by the account cutover.
--
-- tables rebuilt: user_favoritez, user_ratingz, listen_sessionz,
-- playback_progressz, playback_sessionz, feed_eventz, music_play_eventz,
-- play_eventz. each follows the rebuild recipe from the sqlite docs: create
-- the new table, copy, drop the old one, rename the new one into place. do not
-- rename the old table out of the way first; that repoints children at it.
-- the migration runner switches foreign key enforcement off for the whole run
-- and rolls back if the result has any new dangling reference, so dropping a
-- parent (playback_sessionz, referenced by feed_eventz) does not cascade.
--
-- consequence: deleting a user_accountz row no longer cascades to favorites,
-- ratings, listen sessions, playback progress or playback sessions. hard
-- delete removes them explicitly.
--
-- indexes and triggers belong to the dropped table, so they are recreated after
-- each rename with their original definitions.
--
-- the runner drops every view before migrating, and newer sqlite versions
-- re-check all triggers on ALTER TABLE ... RENAME. several triggers read from
-- views that are absent at that point, so the rename fails with "no such
-- table". legacy_alter_table skips that re-check (and leaves other tables'
-- references alone, which is what the recipe wants). it is a connection flag,
-- not part of the transaction, so the runner also resets it.

PRAGMA legacy_alter_table = ON;

-- user_favoritez
CREATE TABLE user_favoritez_new (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
  user_id TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(user_id, target_type, target_id)
);

INSERT INTO user_favoritez_new SELECT * FROM user_favoritez;
DROP TABLE user_favoritez;
ALTER TABLE user_favoritez_new RENAME TO user_favoritez;

CREATE INDEX idx_user_favoritez_created ON user_favoritez(created_at DESC);

CREATE INDEX idx_user_favoritez_target ON user_favoritez(target_type, target_id);

CREATE INDEX idx_user_favoritez_user_id ON user_favoritez(user_id);

CREATE INDEX idx_user_favoritez_user_type ON user_favoritez(user_id, target_type);


-- user_ratingz
CREATE TABLE user_ratingz_new (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
  user_id TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(user_id, target_type, target_id)
);

INSERT INTO user_ratingz_new SELECT * FROM user_ratingz;
DROP TABLE user_ratingz;
ALTER TABLE user_ratingz_new RENAME TO user_ratingz;

CREATE INDEX idx_user_ratingz_created_at ON user_ratingz(created_at DESC);

CREATE INDEX idx_user_ratingz_rating ON user_ratingz(rating);

CREATE INDEX idx_user_ratingz_target ON user_ratingz(target_type, target_id);

CREATE INDEX idx_user_ratingz_updated ON user_ratingz(updated_at DESC);

CREATE INDEX idx_user_ratingz_user_id ON user_ratingz(user_id);

CREATE INDEX idx_user_ratingz_user_type ON user_ratingz(user_id, target_type);

CREATE TRIGGER trg_user_ratingz_updated_at
AFTER UPDATE ON user_ratingz
FOR EACH ROW
WHEN OLD.updated_at = NEW.updated_at OR NEW.updated_at IS NULL
BEGIN
  UPDATE user_ratingz SET updated_at = unixepoch() WHERE id = NEW.id;
END;


-- listen_sessionz
CREATE TABLE listen_sessionz_new (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    user_id TEXT NOT NULL,
    session_type TEXT NOT NULL CHECK (session_type IN ('song', 'album', 'artist', 'taxon', 'playlist', 'shuffle', 'radio')),
    entity_id TEXT,
    label TEXT NOT NULL,
    song_ids TEXT NOT NULL DEFAULT '[]',
    total_songs INTEGER NOT NULL DEFAULT 0,
    songs_completed INTEGER NOT NULL DEFAULT 0,
    total_duration_ms INTEGER NOT NULL DEFAULT 0,
    listened_duration_ms INTEGER NOT NULL DEFAULT 0,
    current_song_index INTEGER NOT NULL DEFAULT 0,
    current_song_position_ms INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed', 'abandoned')),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

INSERT INTO listen_sessionz_new SELECT * FROM listen_sessionz;
DROP TABLE listen_sessionz;
ALTER TABLE listen_sessionz_new RENAME TO listen_sessionz;

CREATE INDEX idx_listen_sessionz_created ON listen_sessionz(created_at DESC);

CREATE INDEX idx_listen_sessionz_status ON listen_sessionz(status);

CREATE INDEX idx_listen_sessionz_updated ON listen_sessionz(updated_at DESC);

CREATE INDEX idx_listen_sessionz_user ON listen_sessionz(user_id);

CREATE INDEX idx_listen_sessionz_user_entity ON listen_sessionz(user_id, entity_id);

CREATE INDEX idx_listen_sessionz_user_status ON listen_sessionz(user_id, status);

CREATE TRIGGER trigger_listen_sessionz_auto_complete_on_status
    AFTER UPDATE OF status ON listen_sessionz
    FOR EACH ROW
    WHEN NEW.status = 'active'
      AND NEW.songs_completed >= NEW.total_songs
      AND NEW.total_songs > 0
BEGIN
    UPDATE listen_sessionz SET status = 'completed' WHERE id = NEW.id;
END;

CREATE TRIGGER trigger_listen_sessionz_updated_at
    AFTER UPDATE ON listen_sessionz
    FOR EACH ROW
    WHEN NEW.updated_at = OLD.updated_at
BEGIN
    UPDATE listen_sessionz SET updated_at = unixepoch() WHERE id = NEW.id;
END;


-- playback_progressz
CREATE TABLE playback_progressz_new (
  user_id           TEXT NOT NULL,
  entity_type       TEXT NOT NULL,
  entity_id         TEXT NOT NULL,
  position_fraction REAL NOT NULL DEFAULT 0,   -- 0..1, the one universal progress value
  position_seconds  REAL,                       -- populated only for time-based media
  duration_seconds  REAL,                       -- populated only for time-based media
  position_locator  TEXT,                       -- domain-specific, e.g. an epub CFI or page number; opaque to shared infra
  completed_at      INTEGER,
  updated_at        INTEGER NOT NULL DEFAULT (unixepoch()), blake3 TEXT,
  PRIMARY KEY (user_id, entity_type, entity_id)
);

INSERT INTO playback_progressz_new SELECT * FROM playback_progressz;
DROP TABLE playback_progressz;
ALTER TABLE playback_progressz_new RENAME TO playback_progressz;

CREATE INDEX idx_playback_progressz_user ON playback_progressz(user_id, updated_at DESC);

CREATE INDEX idx_playback_progressz_user_blake3 ON playback_progressz(user_id, blake3);


-- playback_sessionz
CREATE TABLE playback_sessionz_new (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    user_id TEXT NOT NULL,
    session_type TEXT NOT NULL CHECK (session_type IN (
        'song', 'album', 'artist', 'taxon', 'playlist', 'shuffle', 'radio',
        'video', 'video_series', 'video_season', 'mixed'
    )),
    -- the entity being played (album_id, artist_id, taxon id, playlist_id,
    -- video series/season id; null for single song/video plays or shuffles)
    entity_id TEXT,
    -- display label for the session, e.g. "KMFDM - Angst" or "Voyager S1E1"
    label TEXT NOT NULL,
    -- ordered JSON array of {entity_type, entity_id} objects
    items TEXT NOT NULL DEFAULT '[]',
    -- total number of items in the session
    total_items INTEGER NOT NULL DEFAULT 0,
    -- number of items where >= 90% was played/watched
    items_completed INTEGER NOT NULL DEFAULT 0,
    -- total duration of all items in milliseconds
    total_duration_ms INTEGER NOT NULL DEFAULT 0,
    -- total time played/watched in milliseconds
    played_duration_ms INTEGER NOT NULL DEFAULT 0,
    -- current position: which item index
    current_item_index INTEGER NOT NULL DEFAULT 0,
    -- current position: ms into the current item
    current_item_position_ms INTEGER NOT NULL DEFAULT 0,
    -- session lifecycle
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed', 'abandoned')),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

INSERT INTO playback_sessionz_new SELECT * FROM playback_sessionz;
DROP TABLE playback_sessionz;
ALTER TABLE playback_sessionz_new RENAME TO playback_sessionz;

CREATE INDEX idx_playback_sessionz_created ON playback_sessionz(created_at DESC);

CREATE INDEX idx_playback_sessionz_status ON playback_sessionz(status);

CREATE INDEX idx_playback_sessionz_updated ON playback_sessionz(updated_at DESC);

CREATE INDEX idx_playback_sessionz_user ON playback_sessionz(user_id);

CREATE INDEX idx_playback_sessionz_user_entity ON playback_sessionz(user_id, entity_id);

CREATE INDEX idx_playback_sessionz_user_status ON playback_sessionz(user_id, status);

CREATE TRIGGER trigger_playback_sessionz_auto_complete
    AFTER UPDATE OF items_completed, total_items ON playback_sessionz
    FOR EACH ROW
    WHEN NEW.status IN ('active', 'paused')
      AND NEW.items_completed >= NEW.total_items
      AND NEW.total_items > 0
BEGIN
    UPDATE playback_sessionz SET status = 'completed' WHERE id = NEW.id;
END;

CREATE TRIGGER trigger_playback_sessionz_auto_complete_on_status
    AFTER UPDATE OF status ON playback_sessionz
    FOR EACH ROW
    WHEN NEW.status = 'active'
      AND NEW.items_completed >= NEW.total_items
      AND NEW.total_items > 0
BEGIN
    UPDATE playback_sessionz SET status = 'completed' WHERE id = NEW.id;
END;

CREATE TRIGGER trigger_playback_sessionz_auto_pause
    AFTER INSERT ON playback_sessionz
    FOR EACH ROW
BEGIN
    UPDATE playback_sessionz
    SET status = 'paused'
    WHERE user_id = NEW.user_id
      AND id != NEW.id
      AND status = 'active';
END;

CREATE TRIGGER trigger_playback_sessionz_clamp_completed
    AFTER UPDATE OF total_items ON playback_sessionz
    FOR EACH ROW
    WHEN NEW.items_completed > NEW.total_items
BEGIN
    UPDATE playback_sessionz
    SET items_completed = NEW.total_items
    WHERE id = NEW.id;
END;

CREATE TRIGGER trigger_playback_sessionz_updated_at
    AFTER UPDATE ON playback_sessionz
    FOR EACH ROW
    WHEN NEW.updated_at = OLD.updated_at
BEGIN
    UPDATE playback_sessionz SET updated_at = unixepoch() WHERE id = NEW.id;
END;


-- feed_eventz
CREATE TABLE feed_eventz_new (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),

    feed_type TEXT NOT NULL CHECK (feed_type IN (
        'album',
        'artist',
        'playlist',
        'session',
        'favorite_song', 'favorite_album', 'favorite_artist', 'favorite_playlist',
        'rating_song', 'rating_album', 'rating_artist', 'rating_video',
        'new_image_song', 'new_image_album', 'new_image_artist', 'new_image_playlist',
        'favorite_video',
        'video_watch',
        'video'
    )),

    song_id TEXT,
    album_id TEXT REFERENCES albumz(id) ON DELETE CASCADE,
    artist_id TEXT REFERENCES artistz(id) ON DELETE CASCADE,
    playlist_id TEXT REFERENCES playlistz(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES playback_sessionz(id) ON DELETE CASCADE,
    video_id TEXT REFERENCES videoz(id) ON DELETE CASCADE,

    created_by_user_id TEXT NOT NULL,
    created_by_username TEXT NOT NULL,
    updated_by_user_id TEXT,
    updated_by_username TEXT,

    title TEXT NOT NULL,
    subtitle TEXT,
    description TEXT,

    song_ids TEXT DEFAULT '[]',
    images TEXT DEFAULT '[]',
    extra_images TEXT DEFAULT '[]',
    collage_images TEXT,
    genres TEXT DEFAULT '[]',
    tags TEXT DEFAULT '[]',

    artist_name TEXT,
    album_title TEXT,
    year INTEGER,
    song_count INTEGER,
    songs_added INTEGER DEFAULT 1,
    total_duration_ms INTEGER,
    image_count INTEGER DEFAULT 0,
    urls TEXT DEFAULT '[]',

    rating INTEGER CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),

    session_type TEXT CHECK (session_type IS NULL OR session_type IN (
        'song', 'album', 'artist', 'genre', 'taxon', 'playlist', 'shuffle', 'radio',
        'video', 'video_series', 'video_season', 'mixed'
    )),
    session_status TEXT CHECK (session_status IS NULL OR session_status IN ('active', 'paused', 'completed', 'abandoned')),
    progress_percent REAL,
    songs_completed INTEGER,
    total_songs INTEGER,

    entity_id TEXT,

    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

INSERT INTO feed_eventz_new SELECT * FROM feed_eventz;
DROP TABLE feed_eventz;
ALTER TABLE feed_eventz_new RENAME TO feed_eventz;

CREATE UNIQUE INDEX idx_feed_eventz_album
    ON feed_eventz(album_id, created_by_user_id)
    WHERE feed_type = 'album' AND album_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_artist
    ON feed_eventz(artist_id, created_by_user_id)
    WHERE feed_type = 'artist' AND artist_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_favorite_album
    ON feed_eventz(album_id, created_by_user_id)
    WHERE feed_type = 'favorite_album' AND album_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_favorite_artist
    ON feed_eventz(artist_id, created_by_user_id)
    WHERE feed_type = 'favorite_artist' AND artist_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_favorite_playlist
    ON feed_eventz(playlist_id, created_by_user_id)
    WHERE feed_type = 'favorite_playlist' AND playlist_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_favorite_song
    ON feed_eventz(song_id, created_by_user_id)
    WHERE feed_type = 'favorite_song' AND song_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_favorite_video
    ON feed_eventz(video_id, created_by_user_id)
    WHERE feed_type = 'favorite_video' AND video_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_image_album
    ON feed_eventz(album_id, created_by_user_id)
    WHERE feed_type = 'new_image_album' AND album_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_image_artist
    ON feed_eventz(artist_id, created_by_user_id)
    WHERE feed_type = 'new_image_artist' AND artist_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_image_playlist
    ON feed_eventz(playlist_id, created_by_user_id)
    WHERE feed_type = 'new_image_playlist' AND playlist_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_image_song
    ON feed_eventz(song_id, created_by_user_id)
    WHERE feed_type = 'new_image_song' AND song_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_playlist
    ON feed_eventz(playlist_id)
    WHERE feed_type = 'playlist' AND playlist_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_rating_album
    ON feed_eventz(album_id, created_by_user_id)
    WHERE feed_type = 'rating_album' AND album_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_rating_artist
    ON feed_eventz(artist_id, created_by_user_id)
    WHERE feed_type = 'rating_artist' AND artist_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_rating_song
    ON feed_eventz(song_id, created_by_user_id)
    WHERE feed_type = 'rating_song' AND song_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_rating_video
    ON feed_eventz(video_id, created_by_user_id)
    WHERE feed_type = 'rating_video' AND video_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_session
    ON feed_eventz(session_id)
    WHERE feed_type = 'session' AND session_id IS NOT NULL;

CREATE INDEX idx_feed_eventz_type ON feed_eventz(feed_type);

CREATE INDEX idx_feed_eventz_updated_at ON feed_eventz(updated_at DESC);

CREATE INDEX idx_feed_eventz_user ON feed_eventz(created_by_user_id);

CREATE UNIQUE INDEX idx_feed_eventz_video
    ON feed_eventz(video_id, created_by_user_id)
    WHERE feed_type = 'video' AND video_id IS NOT NULL;

CREATE UNIQUE INDEX idx_feed_eventz_video_watch
    ON feed_eventz(video_id, created_by_user_id)
    WHERE feed_type = 'video_watch' AND video_id IS NOT NULL;

CREATE TRIGGER trg_feed_eventz_updated_at
AFTER UPDATE ON feed_eventz
FOR EACH ROW
WHEN NEW.updated_at = OLD.updated_at
BEGIN
    UPDATE feed_eventz SET updated_at = unixepoch() WHERE id = NEW.id;
END;


-- music_play_eventz
CREATE TABLE music_play_eventz_new (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    media_event_id TEXT,
    song_id TEXT,
    album_id TEXT,
    artist_id TEXT,
    playlist_id TEXT,
    radio_station_id TEXT,
    user_id TEXT,
    session_id TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (media_event_id) REFERENCES media_eventz(id),
    FOREIGN KEY (song_id) REFERENCES songz(id),
    FOREIGN KEY (album_id) REFERENCES albumz(id),
    FOREIGN KEY (artist_id) REFERENCES artistz(id),
    FOREIGN KEY (playlist_id) REFERENCES playlistz(id),
    FOREIGN KEY (radio_station_id) REFERENCES radio_stationz(id)
) STRICT;

INSERT INTO music_play_eventz_new SELECT * FROM music_play_eventz;
DROP TABLE music_play_eventz;
ALTER TABLE music_play_eventz_new RENAME TO music_play_eventz;

CREATE INDEX idx_music_play_eventz_album ON music_play_eventz(album_id);

CREATE INDEX idx_music_play_eventz_artist ON music_play_eventz(artist_id);

CREATE INDEX idx_music_play_eventz_created ON music_play_eventz(created_at DESC);

CREATE INDEX idx_music_play_eventz_playlist ON music_play_eventz(playlist_id);

CREATE INDEX idx_music_play_eventz_radio_station ON music_play_eventz(radio_station_id);

CREATE INDEX idx_music_play_eventz_session ON music_play_eventz(session_id);

CREATE INDEX idx_music_play_eventz_song ON music_play_eventz(song_id);

CREATE INDEX idx_music_play_eventz_song_created ON music_play_eventz(song_id, created_at DESC);

CREATE INDEX idx_music_play_eventz_user ON music_play_eventz(user_id);

CREATE INDEX idx_music_play_eventz_user_created ON music_play_eventz(user_id, created_at DESC);


-- play_eventz
CREATE TABLE play_eventz_new (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    media_event_id TEXT,
    -- what kind of entity was played (null for context-only marker rows,
    -- e.g. a playlist-initiated play with no specific song/video credited)
    entity_type TEXT CHECK (entity_type IS NULL OR entity_type IN ('song', 'video')),
    entity_id TEXT,
    playlist_id TEXT,
    radio_station_id TEXT,
    user_id TEXT,
    session_id TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (media_event_id) REFERENCES media_eventz(id),
    FOREIGN KEY (playlist_id) REFERENCES playlistz(id),
    FOREIGN KEY (radio_station_id) REFERENCES radio_stationz(id)
) STRICT;

INSERT INTO play_eventz_new SELECT * FROM play_eventz;
DROP TABLE play_eventz;
ALTER TABLE play_eventz_new RENAME TO play_eventz;

CREATE INDEX idx_play_eventz_created ON play_eventz(created_at DESC);

CREATE INDEX idx_play_eventz_entity ON play_eventz(entity_type, entity_id);

CREATE INDEX idx_play_eventz_entity_created ON play_eventz(entity_type, entity_id, created_at DESC);

CREATE INDEX idx_play_eventz_playlist ON play_eventz(playlist_id);

CREATE INDEX idx_play_eventz_radio_station ON play_eventz(radio_station_id);

CREATE INDEX idx_play_eventz_session ON play_eventz(session_id);

CREATE INDEX idx_play_eventz_user ON play_eventz(user_id);

CREATE INDEX idx_play_eventz_user_created ON play_eventz(user_id, created_at DESC);

PRAGMA legacy_alter_table = OFF;
