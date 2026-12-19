use serde::{Deserialize, Deserializer, Serialize, Serializer};

use super::types::IrohNodeId;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PeerKey {
    pub scheme: KeyScheme,
    pub public_key: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum KeyScheme {
    Ed25519V1,
    P256V1,
    Unknown {
        id: String,
        version: u32,
        wire_name: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum PeerKeyError {
    InvalidEncoding,
    InvalidScheme,
    InvalidLength,
    UnsupportedScheme,
}

impl std::fmt::Display for PeerKeyError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let text = match self {
            PeerKeyError::InvalidEncoding => "invalid peer key encoding",
            PeerKeyError::InvalidScheme => "invalid peer key scheme",
            PeerKeyError::InvalidLength => "invalid peer key length",
            PeerKeyError::UnsupportedScheme => "unsupported peer key scheme",
        };
        formatter.write_str(text)
    }
}

impl std::error::Error for PeerKeyError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerKeyStatus {
    Resolved,
    Unresolved,
}

pub enum LegacyIrohMigrationFact {
    LegacyEd25519V1Verified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyIrohMigrationError {
    InvalidNodeId,
    MigrationFactNotApplicable,
}

fn valid_scheme_id(id: &str) -> bool {
    !id.is_empty()
        && id.split('-').all(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

fn parse_token(token: &str) -> Result<(String, u32), PeerKeyError> {
    let marker = token.rfind("-v").ok_or(PeerKeyError::InvalidScheme)?;
    if marker == 0 {
        return Err(PeerKeyError::InvalidScheme);
    }
    let id = &token[..marker];
    let version_text = &token[marker + 2..];
    if !valid_scheme_id(id)
        || version_text.is_empty()
        || (version_text.len() > 1 && version_text.starts_with('0'))
        || !version_text.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(PeerKeyError::InvalidScheme);
    }
    let version = version_text
        .parse::<u32>()
        .map_err(|_| PeerKeyError::InvalidScheme)?;
    if version == 0 {
        return Err(PeerKeyError::InvalidScheme);
    }
    Ok((id.to_string(), version))
}

fn unknown_wire_name(id: &str, version: u32) -> String {
    format!("{id}-v{version}")
}

impl PeerKey {
    pub fn canonical_text(&self) -> Result<String, PeerKeyError> {
        let token = match &self.scheme {
            KeyScheme::Ed25519V1 => {
                if self.public_key.len() != 32 {
                    return Err(PeerKeyError::InvalidLength);
                }
                "ed25519-v1"
            }
            KeyScheme::P256V1 => {
                if self.public_key.len() != 65 {
                    return Err(PeerKeyError::InvalidLength);
                }
                if self.public_key.first().copied() != Some(0x04) {
                    return Err(PeerKeyError::InvalidEncoding);
                }
                "p256-v1"
            }
            KeyScheme::Unknown {
                id,
                version,
                wire_name,
            } => {
                if matches!(wire_name.as_str(), "ed25519-v1" | "p256-v1") {
                    return Err(PeerKeyError::InvalidScheme);
                }
                if !valid_scheme_id(id) || *version == 0 {
                    return Err(PeerKeyError::InvalidScheme);
                }
                if wire_name != &unknown_wire_name(id, *version) {
                    return Err(PeerKeyError::InvalidScheme);
                }
                let (parsed_id, parsed_version) =
                    parse_token(wire_name).map_err(|_| PeerKeyError::InvalidScheme)?;
                if parsed_id != *id || parsed_version != *version {
                    return Err(PeerKeyError::InvalidScheme);
                }
                if self.public_key.is_empty() {
                    return Err(PeerKeyError::InvalidLength);
                }
                wire_name
            }
        };
        Ok(format!("{token}:{}", hex::encode(&self.public_key)))
    }

    pub fn parse(text: &str) -> Result<Self, PeerKeyError> {
        if text.matches(':').count() != 1 {
            return Err(PeerKeyError::InvalidEncoding);
        }
        let (token, hex_text) = text.split_once(':').ok_or(PeerKeyError::InvalidEncoding)?;
        if hex_text.is_empty() || !hex_text.len().is_multiple_of(2) {
            return Err(PeerKeyError::InvalidEncoding);
        }
        if !hex_text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(PeerKeyError::InvalidEncoding);
        }
        let public_key = hex::decode(hex_text).map_err(|_| PeerKeyError::InvalidEncoding)?;

        match token {
            "ed25519-v1" => {
                if public_key.len() != 32 {
                    return Err(PeerKeyError::InvalidLength);
                }
                Ok(PeerKey {
                    scheme: KeyScheme::Ed25519V1,
                    public_key,
                })
            }
            "p256-v1" => {
                if public_key.len() != 65 {
                    return Err(PeerKeyError::InvalidLength);
                }
                if public_key.first().copied() != Some(0x04) {
                    return Err(PeerKeyError::InvalidEncoding);
                }
                Ok(PeerKey {
                    scheme: KeyScheme::P256V1,
                    public_key,
                })
            }
            _ => {
                let (id, version) = parse_token(token).map_err(|_| PeerKeyError::InvalidScheme)?;
                if public_key.is_empty() {
                    return Err(PeerKeyError::InvalidLength);
                }
                Ok(PeerKey {
                    scheme: KeyScheme::Unknown {
                        id,
                        version,
                        wire_name: token.to_string(),
                    },
                    public_key,
                })
            }
        }
    }
}

impl Serialize for PeerKey {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let text = self.canonical_text().map_err(serde::ser::Error::custom)?;
        serializer.serialize_str(&text)
    }
}

impl<'de> Deserialize<'de> for PeerKey {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let text = String::deserialize(deserializer)?;
        PeerKey::parse(&text).map_err(serde::de::Error::custom)
    }
}

pub fn peer_key_from_legacy_iroh_node_id(
    node_id: &IrohNodeId,
    migration_fact: &LegacyIrohMigrationFact,
) -> Result<PeerKey, LegacyIrohMigrationError> {
    if !matches!(
        migration_fact,
        LegacyIrohMigrationFact::LegacyEd25519V1Verified
    ) {
        return Err(LegacyIrohMigrationError::MigrationFactNotApplicable);
    }
    if node_id.transport != super::IrohTransport::Iroh
        || node_id.node_id.len() != 64
        || !node_id
            .node_id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(LegacyIrohMigrationError::InvalidNodeId);
    }
    let public_key =
        hex::decode(&node_id.node_id).map_err(|_| LegacyIrohMigrationError::InvalidNodeId)?;
    Ok(PeerKey {
        scheme: KeyScheme::Ed25519V1,
        public_key,
    })
}

pub fn legacy_friend_record_id(node_id: &IrohNodeId) -> String {
    format!("legacy:{:}", hex::encode(node_id.node_id.as_bytes()))
}

pub fn peer_key_friend_record_id(peer_key: &PeerKey) -> Result<String, PeerKeyError> {
    let canonical = peer_key.canonical_text()?;
    Ok(format!(
        "peer:{:}",
        hex::encode(super::sha256_v1(canonical.as_bytes()))
    ))
}
