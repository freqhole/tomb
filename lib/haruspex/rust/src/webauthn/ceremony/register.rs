//! passkey registration: start, finish, and staged verification.

use serde_json::Value as JsonValue;

use super::{RegisterFinishOutcome, RegisterStartArgs, WebauthnCeremony, WebauthnError};
use crate::challenge::{ChallengeKind, SaveChallengeArgs};
use crate::credential::Credential;
use crate::webauthn::PasskeyBackend;

impl<'a> WebauthnCeremony<'a> {
    /// start passkey registration. `args.identity_id` is the identity this
    /// passkey will belong to - see module docs for why the caller resolves
    /// this before calling in, rather than this function taking an invite
    /// code itself.
    pub async fn register_start(
        &self,
        origin: &str,
        args: RegisterStartArgs<'_>,
    ) -> Result<(JsonValue, String), WebauthnError> {
        self.register_start_with_backend(&self.rp(), origin, args)
            .await
    }

    pub async fn register_start_with_backend(
        &self,
        backend: &dyn PasskeyBackend,
        origin: &str,
        args: RegisterStartArgs<'_>,
    ) -> Result<(JsonValue, String), WebauthnError> {
        let RegisterStartArgs {
            identity_id,
            username,
            is_account_link,
            invite_code,
            now,
            challenge_ttl_secs,
        } = args;

        let exclude_credentials = if is_account_link {
            self.stored_passkeys(identity_id).await?
        } else {
            vec![]
        };

        let (ccr, challenge_json) =
            backend.start_registration(origin, identity_id, username, &exclude_credentials)?;

        let nonce = self
            .challenges
            .save(SaveChallengeArgs {
                kind: ChallengeKind::Registration,
                challenge_json,
                identity_id: Some(identity_id),
                username: Some(username.to_string()),
                is_account_link,
                invite_code: invite_code.map(str::to_string),
                created_at: now,
                expires_at: now + challenge_ttl_secs,
            })
            .await?;

        Ok((ccr, nonce))
    }

    /// finish passkey registration: verifies `credential` against the
    /// challenge named by `nonce`, persists the resulting passkey via
    /// `CredentialStore`, and links `node_id` (if given) to the identity.
    pub async fn register_finish(
        &self,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<RegisterFinishOutcome, WebauthnError> {
        self.register_finish_with_backend(&self.rp(), origin, nonce, credential, node_id, now)
            .await
    }

    pub async fn register_finish_with_backend(
        &self,
        backend: &dyn PasskeyBackend,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<RegisterFinishOutcome, WebauthnError> {
        let mut outcome = self
            .verify_registration_with_backend(backend, origin, nonce, credential, now)
            .await?;
        outcome.credential = self.credentials.add_credential(outcome.credential).await?;
        if let Some(node_id) = node_id {
            self.link_node(outcome.credential.identity_id, node_id, now)
                .await?;
        }
        Ok(outcome)
    }

    /// consume and verify the challenge without activating a credential or
    /// linking a device. onboarding completion owns those writes.
    pub async fn verify_registration(
        &self,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        now: i64,
    ) -> Result<RegisterFinishOutcome, WebauthnError> {
        self.verify_registration_with_backend(&self.rp(), origin, nonce, credential, now)
            .await
    }

    pub async fn verify_registration_with_backend(
        &self,
        backend: &dyn PasskeyBackend,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        now: i64,
    ) -> Result<RegisterFinishOutcome, WebauthnError> {
        let challenge = self
            .challenges
            .take(nonce, ChallengeKind::Registration, now)
            .await?
            .ok_or(WebauthnError::InvalidChallenge)?;

        let identity_id = challenge
            .identity_id
            .ok_or_else(|| WebauthnError::Ceremony("challenge missing identity_id".to_string()))?;

        let passkey = backend.finish_registration(origin, credential, &challenge.challenge_json)?;

        Ok(RegisterFinishOutcome {
            credential: Credential {
                id: String::new(),
                identity_id,
                credential_id: passkey.credential_id,
                credential_data: passkey.credential_data,
                name: None,
                created_at: now,
                last_used_at: None,
                deleted_at: None,
            },
            username: challenge
                .username
                .ok_or_else(|| WebauthnError::Ceremony("challenge missing username".to_string()))?,
            is_account_link: challenge.is_account_link,
            invite_code: challenge.invite_code,
        })
    }
}
