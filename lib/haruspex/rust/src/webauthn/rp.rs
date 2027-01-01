//! thin wrapper over `webauthn_rs::Webauthn`, shared so http and p2p
//! transports use one implementation.
//!
//! passkey registration takes the identity's own `Uuid` directly as
//! webauthn-rs's `user_unique_id` - `Identity::id` is already a `Uuid`, so
//! no derivation step is needed.

use uuid::Uuid;
use webauthn_rs::prelude::{Passkey, PublicKeyCredential, RegisterPublicKeyCredential, Url};
use webauthn_rs::{Webauthn, WebauthnBuilder};

use super::{PasskeyBackend, RegisteredPasskey, WebauthnError};
use serde::Serialize;
use serde_json::Value;

/// a relying party wrapper scoped to one `(rp_id, rp_name)` pair. cheap to
/// construct - build a fresh one per request.
pub struct PasskeyRp {
    rp_id: String,
    rp_name: String,
}

impl PasskeyRp {
    pub fn new(rp_id: impl Into<String>, rp_name: impl Into<String>) -> Self {
        Self {
            rp_id: rp_id.into(),
            rp_name: rp_name.into(),
        }
    }
}

fn serialize<T: Serialize>(value: &T, what: &str) -> Result<Value, WebauthnError> {
    serde_json::to_value(value)
        .map_err(|e| WebauthnError::Ceremony(format!("failed to serialize {what}: {e}")))
}

fn state_json<T: Serialize>(state: &T) -> Result<String, WebauthnError> {
    serde_json::to_string(state)
        .map_err(|e| WebauthnError::Ceremony(format!("failed to serialize challenge: {e}")))
}

fn read_state<T: serde::de::DeserializeOwned>(state: &str) -> Result<T, WebauthnError> {
    serde_json::from_str(state)
        .map_err(|e| WebauthnError::Ceremony(format!("failed to deserialize challenge: {e}")))
}

fn read_passkey(value: Value) -> Result<Passkey, WebauthnError> {
    serde_json::from_value(value)
        .map_err(|e| WebauthnError::Ceremony(format!("stored passkey is corrupt: {e}")))
}

fn read_assertion(value: Value) -> Result<PublicKeyCredential, WebauthnError> {
    serde_json::from_value(value).map_err(|e| WebauthnError::InvalidCredential(e.to_string()))
}

impl PasskeyBackend for PasskeyRp {
    fn start_registration(
        &self,
        origin: &str,
        identity_id: Uuid,
        username: &str,
        excluded: &[Value],
    ) -> Result<(Value, String), WebauthnError> {
        let excluded = excluded
            .iter()
            .cloned()
            .map(read_passkey)
            .map(|r| r.map(|p| p.cred_id().clone()))
            .collect::<Result<Vec<_>, _>>()?;
        let (challenge, state) = self
            .build(origin)
            .map_err(WebauthnError::Ceremony)?
            .start_passkey_registration(identity_id, username, username, Some(excluded))
            .map_err(|e| WebauthnError::Ceremony(format!("start_registration failed: {e}")))?;
        Ok((serialize(&challenge, "challenge")?, state_json(&state)?))
    }

    fn finish_registration(
        &self,
        origin: &str,
        credential: Value,
        state: &str,
    ) -> Result<RegisteredPasskey, WebauthnError> {
        let state = read_state(state)?;
        let credential: RegisterPublicKeyCredential = serde_json::from_value(credential)
            .map_err(|e| WebauthnError::InvalidCredential(e.to_string()))?;
        let passkey = self
            .build(origin)
            .map_err(WebauthnError::Ceremony)?
            .finish_passkey_registration(&credential, &state)
            .map_err(|e| WebauthnError::Ceremony(format!("finish_registration failed: {e}")))?;
        Ok(RegisteredPasskey {
            credential_id: passkey.cred_id().to_vec(),
            credential_data: serialize(&passkey, "passkey")?,
        })
    }

    fn start_authentication(
        &self,
        origin: &str,
        credentials: &[Value],
    ) -> Result<(Value, String), WebauthnError> {
        let passkeys = credentials
            .iter()
            .cloned()
            .map(read_passkey)
            .collect::<Result<Vec<_>, _>>()?;
        let (challenge, state) = self
            .build(origin)
            .map_err(WebauthnError::Ceremony)?
            .start_passkey_authentication(&passkeys)
            .map_err(|e| WebauthnError::Ceremony(format!("start_authentication failed: {e}")))?;
        Ok((serialize(&challenge, "challenge")?, state_json(&state)?))
    }

    fn start_discoverable_authentication(
        &self,
        origin: &str,
    ) -> Result<(Value, String), WebauthnError> {
        let (challenge, state) = self
            .build(origin)
            .map_err(WebauthnError::Ceremony)?
            .start_discoverable_authentication()
            .map_err(|e| {
                WebauthnError::Ceremony(format!("start_discoverable_authentication failed: {e}"))
            })?;
        Ok((serialize(&challenge, "challenge")?, state_json(&state)?))
    }

    fn credential_id(&self, credential: &Value) -> Result<Vec<u8>, WebauthnError> {
        Ok(read_assertion(credential.clone())?
            .get_credential_id()
            .to_vec())
    }

    fn finish_authentication(
        &self,
        origin: &str,
        credential: Value,
        state: &str,
    ) -> Result<Vec<u8>, WebauthnError> {
        let credential = read_assertion(credential)?;
        let state = read_state(state)?;
        let result = self
            .build(origin)
            .map_err(WebauthnError::Ceremony)?
            .finish_passkey_authentication(&credential, &state)
            .map_err(|e| WebauthnError::Ceremony(format!("finish_authentication failed: {e}")))?;
        Ok(result.cred_id().to_vec())
    }

    fn finish_discoverable_authentication(
        &self,
        origin: &str,
        credential: Value,
        state: &str,
        stored_credential: Value,
    ) -> Result<Vec<u8>, WebauthnError> {
        let credential = read_assertion(credential)?;
        let state = read_state(state)?;
        let passkey = read_passkey(stored_credential)?;
        let result = self
            .build(origin)
            .map_err(WebauthnError::Ceremony)?
            .finish_discoverable_authentication_v2(&credential, state, &passkey)
            .map_err(|e| {
                WebauthnError::Ceremony(format!("finish_discoverable_authentication failed: {e}"))
            })?;
        Ok(result.cred_id().to_vec())
    }
}

impl PasskeyRp {
    fn build(&self, origin: &str) -> Result<Webauthn, String> {
        let rp_origin = Url::parse(origin).map_err(|e| format!("invalid origin url: {e}"))?;
        WebauthnBuilder::new(&self.rp_id, &rp_origin)
            .map_err(|e| format!("failed to create webauthn builder: {e}"))?
            .rp_name(&self.rp_name)
            .build()
            .map_err(|e| format!("failed to build webauthn: {e}"))
    }
}
