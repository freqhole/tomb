-- keep the disclosed requester card with the private join receipt, not the identity or grant.
ALTER TABLE invite_join_notificationz ADD COLUMN profile TEXT;
