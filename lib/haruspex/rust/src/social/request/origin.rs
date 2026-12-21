//! signed friend statements: the canonical bytes a sender signs for a request or an outcome, and
//! the origin verifier that checks them. the immediate sender is never signed, so a relayed copy
//! verifies exactly like a direct one.

use serde_json::{json, Map, Value};

use crate::identity::{verify_signature, Signature};

use super::super::service::relay::{RelayEvent, RelayOriginBinding, RelayOriginVerifier};

pub const FRIEND_REQUEST_DOMAIN: &str = "haruspex/friend-request/v1";
pub const FRIEND_OUTCOME_DOMAIN: &str = "haruspex/friend-outcome/v1";

fn pick(object: &Value, fields: &[&str]) -> Value {
    Value::Object(
        fields
            .iter()
            .map(|field| ((*field).to_owned(), object[*field].clone()))
            .collect::<Map<_, _>>(),
    )
}

/// RFC 8785 bytes of the statement the event's origin signs for the binding's target.
pub fn statement_bytes(binding: &RelayOriginBinding) -> Result<Vec<u8>, serde_json::Error> {
    let statement = match &binding.event {
        RelayEvent::Request(request) => {
            let event = serde_json::to_value(request)?;
            json!({
                "domain": FRIEND_REQUEST_DOMAIN,
                "from": event["from"],
                "to": binding.target,
                "request_id": event["request_id"],
                "sent_at": event["sent_at"],
                "expires_at": event["expires_at"],
                "introduction": pick(&event["introduction"], &["name", "bio", "accent", "message"]),
            })
        }
        RelayEvent::Outcome(outcome) => {
            let event = serde_json::to_value(outcome)?;
            let profile = match event.get("profile") {
                Some(profile) if !profile.is_null() => pick(profile, &["name", "bio", "accent"]),
                _ => Value::Null,
            };
            json!({
                "domain": FRIEND_OUTCOME_DOMAIN,
                "from": event["from"],
                "to": binding.target,
                "request_id": event["request_id"],
                "outcome": event["outcome"],
                "resolved_at": event["resolved_at"],
                "request_deadline": event["request_deadline"],
                "profile": profile,
            })
        }
    };
    crate::record::canonical_json(&statement).map(String::into_bytes)
}

/// verifies origin evidence that is the json of a [`Signature`] by the key named in `from`.
/// an outcome verifies only when its origin resolved it.
pub struct SignedOriginVerifier;

impl RelayOriginVerifier for SignedOriginVerifier {
    fn verify(&self, evidence: &[u8], binding: &RelayOriginBinding) -> bool {
        let origin = match &binding.event {
            RelayEvent::Request(request) => &request.from,
            RelayEvent::Outcome(outcome) if outcome.from == outcome.resolved_by => &outcome.from,
            RelayEvent::Outcome(_) => return false,
        };
        let (Ok(signature), Ok(statement)) = (
            serde_json::from_slice::<Signature>(evidence),
            statement_bytes(binding),
        ) else {
            return false;
        };
        verify_signature(origin, &statement, &signature)
    }
}
