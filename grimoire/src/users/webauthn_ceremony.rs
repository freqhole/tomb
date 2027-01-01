//! the app's side of passkey ceremonies: which origins may run one, the
//! challenge ttl from config, and whether a node is a known peer. haruspex's
//! `Ceremony` does the rest, for http and p2p alike.

use async_trait::async_trait;
use haruspex::api::passkeys::{Ceremony, CeremonyHost};
use haruspex::webauthn::PasskeyService;

pub use crate::users::accounts::user_from_account;
pub use haruspex::api::passkeys::CeremonyError;

/// the config's rules for a ceremony's origin. http has already validated the
/// origin in its middleware; p2p checks it against `allowed_origins` here.
pub struct Host {
    check_allowed: bool,
}

#[async_trait]
impl CeremonyHost for Host {
    fn rp_id(&self, origin: &str) -> Result<String, CeremonyError> {
        if self.check_allowed {
            let config = crate::config::get_config();
            let allowed = config
                .server
                .as_ref()
                .map(|s| s.auth.allowed_origins.as_slice())
                .unwrap_or(&[]);
            if !allowed.iter().any(|o| o == "any" || o == origin) {
                return Err(CeremonyError::Forbidden(format!(
                    "origin '{origin}' is not in allowed_origins"
                )));
            }
        }
        crate::config::extract_rp_id(origin).ok_or_else(|| {
            CeremonyError::BadRequest("could not extract rp_id from origin url".into())
        })
    }

    async fn node_is_trusted(&self, node_id: &str) -> bool {
        crate::federation::is_known_peer(node_id).await
    }
}

/// a passkey service and the host rules for one request.
pub struct Ceremonies {
    service: PasskeyService,
    host: Host,
}

impl Ceremonies {
    pub fn api(&self) -> Ceremony<'_, Host> {
        Ceremony {
            service: &self.service,
            host: &self.host,
        }
    }
}

/// the challenge ttl, in seconds, from config (default 15 minutes).
fn challenge_ttl_secs() -> i64 {
    crate::config::get_config()
        .server
        .as_ref()
        .map(|s| s.auth.webauthn_challenge_ttl_minutes)
        .unwrap_or(15) as i64
        * 60
}

/// open the ceremony stores. `check_allowed` is for transports that have not
/// validated the origin themselves.
pub async fn open(check_allowed: bool) -> Result<Ceremonies, CeremonyError> {
    let pool = crate::database::connect_haruspex()
        .await
        .map_err(|error| CeremonyError::Internal(format!("failed to open auth store: {error}")))?;
    Ok(Ceremonies {
        service: PasskeyService::new(pool, "freqhole", challenge_ttl_secs()),
        host: Host { check_allowed },
    })
}
