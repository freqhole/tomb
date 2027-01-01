use serde_json::Value;
use uuid::Uuid;

use super::WebauthnError;

/// provider-neutral ceremony boundary. challenge state and stored credentials
/// remain opaque serialized provider data, not a portable interchange format.
/// implementations are trusted to verify each response against its state and
/// origin. targeted authentication must restrict credentials to those in its
/// saved state; `credential_id` only selects a candidate before verification.
pub trait PasskeyBackend: Send + Sync {
    fn start_registration(
        &self,
        origin: &str,
        identity_id: Uuid,
        username: &str,
        excluded: &[Value],
    ) -> Result<(Value, String), WebauthnError>;

    fn finish_registration(
        &self,
        origin: &str,
        credential: Value,
        state: &str,
    ) -> Result<RegisteredPasskey, WebauthnError>;

    fn start_authentication(
        &self,
        origin: &str,
        credentials: &[Value],
    ) -> Result<(Value, String), WebauthnError>;

    fn start_discoverable_authentication(
        &self,
        origin: &str,
    ) -> Result<(Value, String), WebauthnError>;

    fn credential_id(&self, credential: &Value) -> Result<Vec<u8>, WebauthnError>;

    fn finish_authentication(
        &self,
        origin: &str,
        credential: Value,
        state: &str,
    ) -> Result<Vec<u8>, WebauthnError>;

    fn finish_discoverable_authentication(
        &self,
        origin: &str,
        credential: Value,
        state: &str,
        stored_credential: Value,
    ) -> Result<Vec<u8>, WebauthnError>;
}

pub struct RegisteredPasskey {
    pub credential_id: Vec<u8>,
    pub credential_data: Value,
}
