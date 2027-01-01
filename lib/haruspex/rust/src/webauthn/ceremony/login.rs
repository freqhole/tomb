//! passkey authentication: start and finish.

use serde_json::Value as JsonValue;
use uuid::Uuid;

use super::{LoginFinishOutcome, WebauthnCeremony, WebauthnError};
use crate::challenge::{ChallengeKind, SaveChallengeArgs};
use crate::webauthn::PasskeyBackend;

impl<'a> WebauthnCeremony<'a> {
    /// start passkey authentication. `identity` is `Some((identity_id,
    /// username))` for the targeted flow (specific credentials offered), or
    /// `None` for the discoverable flow (the authenticator presents whatever
    /// passkeys it has for this rp; the identity is resolved from the
    /// credential's raw id in `login_finish`).
    pub async fn login_start(
        &self,
        origin: &str,
        identity: Option<(Uuid, &str)>,
        now: i64,
        challenge_ttl_secs: i64,
    ) -> Result<(JsonValue, String), WebauthnError> {
        self.login_start_with_backend(&self.rp(), origin, identity, now, challenge_ttl_secs)
            .await
    }

    pub async fn login_start_with_backend(
        &self,
        backend: &dyn PasskeyBackend,
        origin: &str,
        identity: Option<(Uuid, &str)>,
        now: i64,
        challenge_ttl_secs: i64,
    ) -> Result<(JsonValue, String), WebauthnError> {
        match identity {
            Some((identity_id, username)) => {
                let passkeys = self.stored_passkeys(identity_id).await?;
                if passkeys.is_empty() {
                    return Err(WebauthnError::NoCredentials);
                }

                let (rcr, challenge_json) = backend.start_authentication(origin, &passkeys)?;

                let nonce = self
                    .challenges
                    .save(SaveChallengeArgs {
                        kind: ChallengeKind::Authentication,
                        challenge_json,
                        identity_id: Some(identity_id),
                        username: Some(username.to_string()),
                        is_account_link: false,
                        invite_code: None,
                        created_at: now,
                        expires_at: now + challenge_ttl_secs,
                    })
                    .await?;

                Ok((rcr, nonce))
            }
            None => {
                let (rcr, challenge_json) = backend.start_discoverable_authentication(origin)?;

                let nonce = self
                    .challenges
                    .save(SaveChallengeArgs {
                        kind: ChallengeKind::DiscoverableAuthentication,
                        challenge_json,
                        identity_id: None,
                        username: None,
                        is_account_link: false,
                        invite_code: None,
                        created_at: now,
                        expires_at: now + challenge_ttl_secs,
                    })
                    .await?;

                Ok((rcr, nonce))
            }
        }
    }

    /// finish passkey authentication, handling both the targeted and
    /// discoverable flows transparently: it tries both challenge kinds
    /// under the same nonce since the caller does not know which flow
    /// produced it. on success, links `node_id`
    /// (if given) to the authenticated identity.
    pub async fn login_finish(
        &self,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<LoginFinishOutcome, WebauthnError> {
        self.login_finish_with_backend(&self.rp(), origin, nonce, credential, node_id, now)
            .await
    }

    pub async fn login_finish_with_backend(
        &self,
        backend: &dyn PasskeyBackend,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<LoginFinishOutcome, WebauthnError> {
        let targeted = self
            .challenges
            .take(nonce, ChallengeKind::Authentication, now)
            .await?;
        let challenge = match targeted {
            Some(c) => c,
            None => self
                .challenges
                .take(nonce, ChallengeKind::DiscoverableAuthentication, now)
                .await?
                .ok_or(WebauthnError::InvalidChallenge)?,
        };

        let (identity_id, credential_id) =
            if challenge.kind == ChallengeKind::DiscoverableAuthentication {
                // identify the owning identity from the credential's raw id
                // directly, rather than trusting a user handle the authenticator
                // may not have sent.
                let cred_id = backend.credential_id(&credential)?;
                let stored = self
                    .credentials
                    .get_credential(&cred_id)
                    .await?
                    .ok_or(WebauthnError::AuthenticationFailed)?;
                let identity_id = stored.identity_id;

                let credential_id = backend.finish_discoverable_authentication(
                    origin,
                    credential,
                    &challenge.challenge_json,
                    stored.credential_data,
                )?;

                (identity_id, credential_id)
            } else {
                let identity_id = challenge.identity_id.ok_or_else(|| {
                    WebauthnError::Ceremony("challenge missing identity_id".to_string())
                })?;

                let credential_id =
                    backend.finish_authentication(origin, credential, &challenge.challenge_json)?;

                (identity_id, credential_id)
            };

        self.identities
            .get_identity(identity_id)
            .await?
            .filter(|identity| identity.deleted_at.is_none())
            .ok_or(WebauthnError::AuthenticationFailed)?;
        self.credentials
            .touch_last_used(&credential_id, now)
            .await?;

        if let Some(node_id) = node_id {
            self.link_node(identity_id, node_id, now).await?;
        }

        Ok(LoginFinishOutcome { identity_id })
    }
}
