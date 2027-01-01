use crate::identity::PeerKey;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum SocialOwner {
    Peer(PeerKey),
    Account(Uuid),
    App {
        namespace: String,
        stable_id: String,
    },
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[non_exhaustive]
pub enum SocialOwnerError {
    #[error("invalid peer-key owner")]
    InvalidPeerKey,
    #[error("application owner namespace is empty")]
    EmptyNamespace,
    #[error("application owner stable id is empty")]
    EmptyStableId,
}

impl SocialOwner {
    pub fn peer(peer: PeerKey) -> Self {
        Self::Peer(peer)
    }

    pub fn account(account_id: Uuid) -> Self {
        Self::Account(account_id)
    }

    pub fn app(
        namespace: impl Into<String>,
        stable_id: impl Into<String>,
    ) -> Result<Self, SocialOwnerError> {
        let owner = Self::App {
            namespace: namespace.into(),
            stable_id: stable_id.into(),
        };
        owner.try_partition_key()?;
        Ok(owner)
    }

    pub fn try_partition_key(&self) -> Result<String, SocialOwnerError> {
        match self {
            Self::Peer(peer) => peer
                .canonical_text()
                .map_err(|_| SocialOwnerError::InvalidPeerKey),
            Self::Account(account_id) => Ok(format!("account:v1:{account_id}")),
            Self::App {
                namespace,
                stable_id,
            } => {
                if namespace.is_empty() {
                    return Err(SocialOwnerError::EmptyNamespace);
                }
                if stable_id.is_empty() {
                    return Err(SocialOwnerError::EmptyStableId);
                }
                Ok(format!(
                    "app:v1:{}:{}",
                    hex::encode(namespace.as_bytes()),
                    hex::encode(stable_id.as_bytes()),
                ))
            }
        }
    }

    pub fn peer_key(&self) -> Option<&PeerKey> {
        match self {
            Self::Peer(peer) => Some(peer),
            Self::Account(_) | Self::App { .. } => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer() -> PeerKey {
        PeerKey::parse(&format!("ed25519-v1:{}", "ab".repeat(32))).unwrap()
    }

    #[test]
    fn peer_owners_keep_the_exact_legacy_partition_key() {
        let peer = peer();
        assert_eq!(
            SocialOwner::Peer(peer.clone()).try_partition_key().unwrap(),
            peer.canonical_text().unwrap()
        );
    }

    #[test]
    fn account_and_application_owners_are_domain_separated_and_canonical() {
        let account = Uuid::parse_str("E10B3E4C-9E2D-49A2-8AB3-8783C60C25B4").unwrap();
        assert_eq!(
            SocialOwner::Account(account).try_partition_key().unwrap(),
            "account:v1:e10b3e4c-9e2d-49a2-8ab3-8783c60c25b4"
        );
        assert_eq!(
            SocialOwner::App {
                namespace: "one:two".into(),
                stable_id: "alice".into(),
            }
            .try_partition_key()
            .unwrap(),
            "app:v1:6f6e653a74776f:616c696365"
        );
        assert_ne!(
            SocialOwner::App {
                namespace: "one:two".into(),
                stable_id: "alice".into(),
            }
            .try_partition_key()
            .unwrap(),
            SocialOwner::App {
                namespace: "one".into(),
                stable_id: "two:alice".into(),
            }
            .try_partition_key()
            .unwrap()
        );
    }

    #[test]
    fn account_owners_match_shared_uuid_cases() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../fixtures/social/owner-parity.json"))
                .unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let input = case["account_id"].as_str().unwrap();
            let parsed = Uuid::parse_str(input);
            if case["valid"].as_bool().unwrap() {
                let owner = SocialOwner::account(parsed.unwrap());
                assert_eq!(
                    owner.try_partition_key().unwrap(),
                    case["partition_key"].as_str().unwrap(),
                    "{}",
                    case["name"]
                );
            } else {
                assert!(parsed.is_err(), "{}", case["name"]);
            }
        }
    }

    #[test]
    fn invalid_app_owners_are_rejected() {
        assert_eq!(
            SocialOwner::App {
                namespace: String::new(),
                stable_id: "alice".into(),
            }
            .try_partition_key(),
            Err(SocialOwnerError::EmptyNamespace)
        );
        assert_eq!(
            SocialOwner::App {
                namespace: "calendar".into(),
                stable_id: String::new(),
            }
            .try_partition_key(),
            Err(SocialOwnerError::EmptyStableId)
        );
    }
}
