-- verified passkeys are staged outside credentialz until account preparation
-- and the invite/credential/device transaction complete.
CREATE TABLE registration_completionz (
    nonce TEXT PRIMARY KEY,
    pending_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE INDEX idx_registration_completionz_expires_at
    ON registration_completionz(expires_at);
