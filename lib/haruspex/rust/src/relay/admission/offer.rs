//! the authority's sealing evidence as one opaque token: the recipient statement and the
//! delegation to one relay hub, each signed by the authority's identity key. invites and
//! hosted-app entries carry it; the scope comes from where it is carried (the authority and app),
//! never from the token itself.

use serde::{Deserialize, Serialize};

use super::{Delegation, Recipient, Refusal, Relay, Scope, KEM_BYTES, SUITE};
use crate::{
    identity::{
        signing::{base64url_decode, base64url_encode},
        verify_signature, PeerKey, Signature,
    },
    record::canonical_json,
};

pub(crate) const MAX_OFFER_CHARS: usize = 2_048;
const MAX_RELAY_APP_BYTES: usize = 128;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Token {
    v: u8,
    suite: String,
    public_key: String,
    generation: u64,
    valid_until_ms: u64,
    recipient_sig: Signature,
    relay_app: String,
    relay_key: PeerKey,
    delegation_valid_until_ms: u64,
    delegation_sig: Signature,
}

/// verified evidence: both statements are signed by the scope's authority.
#[derive(Clone)]
pub(crate) struct Offer {
    pub(crate) recipient: Recipient,
    pub(crate) recipient_sig: Signature,
    pub(crate) delegation: Delegation,
    pub(crate) delegation_sig: Signature,
}

impl Offer {
    /// signs both statements; `sign` must be the scope endpoint's identity key.
    pub(crate) fn issue(
        recipient: Recipient,
        delegation: Delegation,
        sign: impl Fn(&[u8]) -> Option<Signature>,
    ) -> Result<String, Refusal> {
        let recipient_sig = sign(&recipient.signing_bytes()?).ok_or(Refusal::Signature)?;
        let delegation_sig = sign(&delegation.signing_bytes()?).ok_or(Refusal::Signature)?;
        Ok(Self {
            recipient,
            recipient_sig,
            delegation,
            delegation_sig,
        }
        .encode())
    }

    pub(crate) fn encode(&self) -> String {
        let token = Token {
            v: 1,
            suite: self.recipient.suite.clone(),
            public_key: base64url_encode(&self.recipient.public_key),
            generation: self.recipient.generation,
            valid_until_ms: self.recipient.valid_until_ms,
            recipient_sig: self.recipient_sig.clone(),
            relay_app: self.delegation.relay.app.clone(),
            relay_key: self.delegation.relay.key.clone(),
            delegation_valid_until_ms: self.delegation.valid_until_ms,
            delegation_sig: self.delegation_sig.clone(),
        };
        let json = canonical_json(&serde_json::to_value(token).expect("a token serializes"))
            .expect("a token is canonical");
        base64url_encode(json.as_bytes())
    }

    /// strict: canonical encoding only, both signatures by the scope's authority, and still live.
    pub(crate) fn decode(text: &str, scope: &Scope, now_ms: u64) -> Result<Self, Refusal> {
        if text.is_empty() || text.len() > MAX_OFFER_CHARS {
            return Err(Refusal::Schema);
        }
        let bytes = base64url_decode(text).ok_or(Refusal::Schema)?;
        let value: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|_| Refusal::Schema)?;
        if canonical_json(&value).ok().as_deref().map(str::as_bytes) != Some(&bytes[..]) {
            return Err(Refusal::Schema);
        }
        let token: Token = serde_json::from_value(value).map_err(|_| Refusal::Schema)?;
        let public_key: [u8; KEM_BYTES] = base64url_decode(&token.public_key)
            .and_then(|key| key.try_into().ok())
            .ok_or(Refusal::Schema)?;
        if token.v != 1
            || token.suite != SUITE
            || token.relay_app.is_empty()
            || token.relay_app.len() > MAX_RELAY_APP_BYTES
        {
            return Err(Refusal::Schema);
        }
        let offer = Self {
            recipient: Recipient {
                scope: scope.clone(),
                suite: token.suite,
                public_key,
                generation: token.generation,
                valid_until_ms: token.valid_until_ms,
            },
            recipient_sig: token.recipient_sig,
            delegation: Delegation {
                scope: scope.clone(),
                relay: Relay {
                    app: token.relay_app,
                    key: token.relay_key,
                },
                valid_until_ms: token.delegation_valid_until_ms,
            },
            delegation_sig: token.delegation_sig,
        };
        for (bytes, signature) in [
            (offer.recipient.signing_bytes()?, &offer.recipient_sig),
            (offer.delegation.signing_bytes()?, &offer.delegation_sig),
        ] {
            if !verify_signature(&scope.endpoint, &bytes, signature) {
                return Err(Refusal::Signature);
            }
        }
        if now_ms >= offer.valid_until_ms() {
            return Err(Refusal::Time);
        }
        Ok(offer)
    }

    /// the selection this verified evidence names; trusted only as far as its source is (an
    /// authenticated friend entry or invite link at the applicant, the authority's own key store
    /// at the authority).
    #[cfg(feature = "seal")]
    pub(crate) fn selection(&self) -> Result<super::Selection<'_>, Refusal> {
        use sha2::{Digest, Sha256};
        Ok(super::Selection {
            scope: &self.recipient.scope,
            recipient: Sha256::digest(self.recipient.signing_bytes()?).into(),
            delegation: Sha256::digest(self.delegation.signing_bytes()?).into(),
        })
    }

    pub(crate) fn valid_until_ms(&self) -> u64 {
        self.recipient
            .valid_until_ms
            .min(self.delegation.valid_until_ms)
    }
}
