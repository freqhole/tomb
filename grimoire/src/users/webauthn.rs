//! passkey management for an account: grimoire's response mapping over
//! haruspex's `PasskeyManagement`. every operation is scoped to the owning
//! user; a row id that is not theirs changes nothing.

use crate::database;
use crate::response::GrimoireResponse;
use crate::users::accounts::identity_id_for_user;
use crate::users::webauthn_models::PasskeyCredentialSummary;
use haruspex::credential::sqlite::SqliteCredentialStore;
use haruspex::credential::PasskeyManagement;

pub struct WebAuthnService;

impl WebAuthnService {
    pub fn new() -> Self {
        Self
    }

    async fn passkeys(&self) -> Result<SqliteCredentialStore, crate::error::ErrorDetail> {
        Ok(SqliteCredentialStore::new(
            database::connect_haruspex().await?,
        ))
    }

    /// the user's passkeys as summaries (id, created, last used, name).
    pub async fn list_credentials_meta(
        &self,
        user_id: &str,
    ) -> GrimoireResponse<Vec<PasskeyCredentialSummary>> {
        let Some(account) = identity_id_for_user(user_id) else {
            return GrimoireResponse::success("found 0 credential(s)", Vec::new());
        };
        let store = match self.passkeys().await {
            Ok(store) => store,
            Err(e) => return GrimoireResponse::failure("failed to list credentials", vec![e]),
        };
        match store.list_passkeys(account).await {
            Ok(passkeys) => {
                let out: Vec<_> = passkeys
                    .into_iter()
                    .map(|passkey| PasskeyCredentialSummary {
                        id: passkey.id,
                        created_at: passkey.created_at,
                        last_used_at: passkey.last_used_at,
                        name: passkey.name,
                    })
                    .collect();
                GrimoireResponse::success(format!("found {} credential(s)", out.len()), out)
            }
            Err(e) => GrimoireResponse::failure("failed to list credentials", vec![e.into()]),
        }
    }

    /// delete one of a user's passkeys by row id.
    pub async fn delete_credential(
        &self,
        credential_row_id: &str,
        user_id: &str,
    ) -> GrimoireResponse<()> {
        let Some(account) = identity_id_for_user(user_id) else {
            return GrimoireResponse::success("credential deleted", ());
        };
        let store = match self.passkeys().await {
            Ok(store) => store,
            Err(e) => return GrimoireResponse::failure("failed to delete credential", vec![e]),
        };
        match store.delete_passkey(account, credential_row_id).await {
            Ok(()) => GrimoireResponse::success("credential deleted", ()),
            Err(e) => GrimoireResponse::failure("failed to delete credential", vec![e.into()]),
        }
    }

    /// set or clear the name on one of a user's passkeys.
    pub async fn update_passkey_name(
        &self,
        credential_row_id: &str,
        user_id: &str,
        name: Option<&str>,
    ) -> GrimoireResponse<()> {
        let Some(account) = identity_id_for_user(user_id) else {
            return GrimoireResponse::success("passkey name updated", ());
        };
        let store = match self.passkeys().await {
            Ok(store) => store,
            Err(e) => return GrimoireResponse::failure("failed to update passkey name", vec![e]),
        };
        match store.rename_passkey(account, credential_row_id, name).await {
            Ok(()) => GrimoireResponse::success("passkey name updated", ()),
            Err(e) => GrimoireResponse::failure("failed to update passkey name", vec![e.into()]),
        }
    }
}

impl Default for WebAuthnService {
    fn default() -> Self {
        Self::new()
    }
}
