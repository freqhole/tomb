//! fail-closed strong authorization while operation-bound assertions are unavailable.

use async_trait::async_trait;

use crate::acl::Caller;
use crate::knock::{StrongAssertion, StrongAuthorizationError, StrongAuthorizer, StrongProof};

/// a strong-authorizer port that never grants authorization.
#[derive(Debug, Default)]
pub struct UnavailableStrongAuthorizer;

impl UnavailableStrongAuthorizer {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl StrongAuthorizer for UnavailableStrongAuthorizer {
    async fn require_strong(
        &self,
        _caller: &Caller,
        _operation: &str,
        assertion: Option<&StrongAssertion>,
    ) -> Result<StrongProof, StrongAuthorizationError> {
        match assertion {
            None => Err(StrongAuthorizationError::MissingProof),
            Some(assertion) if assertion.proof.is_empty() => {
                Err(StrongAuthorizationError::InvalidProof)
            }
            Some(_) => Err(StrongAuthorizationError::Unavailable),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acl::Role;

    #[tokio::test]
    async fn shared_cases_and_captured_assertions_never_authorize() {
        let fixtures: serde_json::Value = serde_json::from_str(include_str!(
            "../../fixtures/identity/strong-unavailable.json"
        ))
        .unwrap();
        let caller = Caller::new("device", Role::Admin);
        let authorizer = UnavailableStrongAuthorizer::new();
        for case in fixtures["cases"].as_array().unwrap() {
            let assertion = case["proof"].as_str().map(|proof| StrongAssertion {
                proof: proof.to_string(),
            });
            let result = authorizer
                .require_strong(
                    &caller,
                    case["operation"].as_str().unwrap(),
                    assertion.as_ref(),
                )
                .await;
            let expected = match case["expected"].as_str().unwrap() {
                "missing_proof" => StrongAuthorizationError::MissingProof,
                "invalid_proof" => StrongAuthorizationError::InvalidProof,
                "unavailable" => StrongAuthorizationError::Unavailable,
                _ => panic!("unknown expected result"),
            };
            assert_eq!(result, Err(expected));
        }

        // real captures are gitignored (kept local only), so a clean checkout skips them.
        let real = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("fixtures/identity/assertions/real");
        for name in ["passkey.json", "fido-security-key.json"] {
            let Ok(proof) = std::fs::read_to_string(real.join(name)) else {
                eprintln!("skipping missing real capture {name}");
                continue;
            };
            let assertion = StrongAssertion { proof };
            assert_eq!(
                authorizer
                    .require_strong(&caller, "rotate_key", Some(&assertion))
                    .await,
                Err(StrongAuthorizationError::Unavailable)
            );
        }
    }
}
