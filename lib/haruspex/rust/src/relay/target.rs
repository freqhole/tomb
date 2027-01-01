//! who an item is held for, in its one wire text: a peer key (a device or an identity, the
//! kind's registry row says which) or `locator:<hex of 32 bytes>`, a secret capability that
//! names a backup slot without naming anyone.

use std::fmt;
use std::str::FromStr;

use crate::identity::PeerKey;

pub const LOCATOR_PREFIX: &str = "locator:";

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum RelayTarget {
    Peer(PeerKey),
    Locator([u8; 32]),
}

/// a text that is neither a peer key nor a locator; the relay answers `invalid`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidRelayTarget;

impl fmt::Display for InvalidRelayTarget {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("invalid relay target")
    }
}

impl std::error::Error for InvalidRelayTarget {}

impl FromStr for RelayTarget {
    type Err = InvalidRelayTarget;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let Some(hex_text) = text.strip_prefix(LOCATOR_PREFIX) else {
            return PeerKey::parse(text)
                .map(Self::Peer)
                .map_err(|_| InvalidRelayTarget);
        };
        // lowercase only, so one locator has exactly one text.
        if hex_text.bytes().any(|byte| byte.is_ascii_uppercase()) {
            return Err(InvalidRelayTarget);
        }
        let mut locator = [0u8; 32];
        hex::decode_to_slice(hex_text, &mut locator).map_err(|_| InvalidRelayTarget)?;
        Ok(Self::Locator(locator))
    }
}

impl fmt::Display for RelayTarget {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Peer(key) => formatter.write_str(&key.canonical_text().map_err(|_| fmt::Error)?),
            Self::Locator(locator) => write!(formatter, "{LOCATOR_PREFIX}{}", hex::encode(locator)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_targets_match_the_shared_fixture() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/relay/v2/targets.json")).unwrap();
        for text in fixture["valid"].as_array().unwrap() {
            let text = text.as_str().unwrap();
            let target: RelayTarget = text.parse().unwrap_or_else(|_| panic!("{text}"));
            assert_eq!(target.to_string(), text);
        }
        for case in fixture["normalized"].as_array().unwrap() {
            let text = case["input"].as_str().unwrap();
            let target: RelayTarget = text.parse().unwrap_or_else(|_| panic!("{text}"));
            assert_eq!(target.to_string(), case["output"].as_str().unwrap());
        }
        for text in fixture["invalid"].as_array().unwrap() {
            let text = text.as_str().unwrap();
            assert!(text.parse::<RelayTarget>().is_err(), "{text}");
        }
    }
}
