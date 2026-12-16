-- migration 102: drop the legacy account tables.
--
-- accounts, credentials, devices, invite codes and knock requests live in
-- haruspex's own database now. the migration runner carries the rows over and
-- rewrites every user id column to the haruspex identity id between migration
-- 101 and this one (see grimoire/src/cutover), so by the time this runs
-- nothing reads these tables. dropping a table also drops its indexes and
-- triggers.
--
-- webauthn_challenges only held in-flight legacy passkey ceremonies; haruspex
-- keeps its own, so nothing is carried over from it.

DROP TABLE IF EXISTS invite_codez;
DROP TABLE IF EXISTS knock_requestz;
DROP TABLE IF EXISTS user_credentialz;
DROP TABLE IF EXISTS user_peer_nodez;
DROP TABLE IF EXISTS webauthn_challenges;
DROP TABLE IF EXISTS user_accountz;
