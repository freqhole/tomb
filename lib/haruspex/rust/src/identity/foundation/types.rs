use super::peer_key::PeerKey;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum KeyClass {
    Strong,
    Routine,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum KeyStatus {
    Active,
    Retired,
    Revoked,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyEntry {
    pub key: PeerKey,
    pub class: KeyClass,
    pub status: KeyStatus,
    pub added_at: i64,
    pub rp_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum EndpointKind {
    Iroh,
    Https,
    Dns,
    Hub,
    Unknown { wire_name: String },
}

impl Serialize for EndpointKind {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let wire_name = match self {
            EndpointKind::Iroh => "iroh",
            EndpointKind::Https => "https",
            EndpointKind::Dns => "dns",
            EndpointKind::Hub => "hub",
            EndpointKind::Unknown { wire_name } => {
                if matches!(wire_name.as_str(), "iroh" | "https" | "dns" | "hub") {
                    return Err(serde::ser::Error::custom("known endpoint kind as unknown"));
                }
                wire_name
            }
        };
        serializer.serialize_str(wire_name)
    }
}

impl<'de> Deserialize<'de> for EndpointKind {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let wire_name = String::deserialize(deserializer)?;
        Ok(match wire_name.as_str() {
            "iroh" => EndpointKind::Iroh,
            "https" => EndpointKind::Https,
            "dns" => EndpointKind::Dns,
            "hub" => EndpointKind::Hub,
            _ => EndpointKind::Unknown { wire_name },
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub kind: EndpointKind,
    pub address: String,
}

impl Serialize for Endpoint {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        use serde::ser::SerializeStruct;
        let mut state = serializer.serialize_struct("Endpoint", 2)?;
        state.serialize_field("kind", &self.kind)?;
        state.serialize_field("address", &self.address)?;
        state.end()
    }
}

impl<'de> Deserialize<'de> for Endpoint {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct EndpointWire {
            kind: EndpointKind,
            address: String,
        }
        let wire = EndpointWire::deserialize(deserializer)?;
        Ok(Endpoint {
            kind: wire.kind,
            address: wire.address,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SuiteRef {
    pub id: String,
    pub version: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum SuiteId {
    Ed25519V1,
    P256V1,
    Aes256GcmV1,
    HkdfSha256V1,
    P256EcdhHkdfSha256V1,
    Sha256V1,
    Unknown { id: String, version: u32 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum SuiteError {
    KnownPairAsUnknown,
}

impl SuiteId {
    pub fn suite_ref(&self) -> Result<SuiteRef, SuiteError> {
        Ok(match self {
            SuiteId::Ed25519V1 => SuiteRef {
                id: "ed25519-v1".to_string(),
                version: 1,
            },
            SuiteId::P256V1 => SuiteRef {
                id: "p256-v1".to_string(),
                version: 1,
            },
            SuiteId::Aes256GcmV1 => SuiteRef {
                id: "aes-256-gcm-v1".to_string(),
                version: 1,
            },
            SuiteId::HkdfSha256V1 => SuiteRef {
                id: "hkdf-sha256-v1".to_string(),
                version: 1,
            },
            SuiteId::P256EcdhHkdfSha256V1 => SuiteRef {
                id: "p256-ecdh-hkdf-sha256-v1".to_string(),
                version: 1,
            },
            SuiteId::Sha256V1 => SuiteRef {
                id: "sha256-v1".to_string(),
                version: 1,
            },
            SuiteId::Unknown { id, version } => {
                if !matches!(SuiteId::parse(id, *version), SuiteId::Unknown { .. }) {
                    return Err(SuiteError::KnownPairAsUnknown);
                }
                SuiteRef {
                    id: id.clone(),
                    version: *version,
                }
            }
        })
    }

    pub fn canonical_id(&self) -> Option<(&'static str, u32)> {
        match self {
            SuiteId::Ed25519V1 => Some(("ed25519-v1", 1)),
            SuiteId::P256V1 => Some(("p256-v1", 1)),
            SuiteId::Aes256GcmV1 => Some(("aes-256-gcm-v1", 1)),
            SuiteId::HkdfSha256V1 => Some(("hkdf-sha256-v1", 1)),
            SuiteId::P256EcdhHkdfSha256V1 => Some(("p256-ecdh-hkdf-sha256-v1", 1)),
            SuiteId::Sha256V1 => Some(("sha256-v1", 1)),
            SuiteId::Unknown { .. } => None,
        }
    }

    pub fn parse(id: &str, version: u32) -> Self {
        match (id, version) {
            ("ed25519-v1", 1) => SuiteId::Ed25519V1,
            ("p256-v1", 1) => SuiteId::P256V1,
            ("aes-256-gcm-v1", 1) => SuiteId::Aes256GcmV1,
            ("hkdf-sha256-v1", 1) => SuiteId::HkdfSha256V1,
            ("p256-ecdh-hkdf-sha256-v1", 1) => SuiteId::P256EcdhHkdfSha256V1,
            ("sha256-v1", 1) => SuiteId::Sha256V1,
            _ => SuiteId::Unknown {
                id: id.to_string(),
                version,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct IrohNodeId {
    pub transport: IrohTransport,
    pub node_id: String,
}

impl Serialize for IrohNodeId {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        use serde::ser::SerializeStruct;
        let mut state = serializer.serialize_struct("IrohNodeId", 2)?;
        state.serialize_field("transport", &"iroh")?;
        state.serialize_field("node_id", &self.node_id)?;
        state.end()
    }
}

impl<'de> Deserialize<'de> for IrohNodeId {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct IrohNodeIdWire {
            transport: IrohTransport,
            node_id: String,
        }
        let wire = IrohNodeIdWire::deserialize(deserializer)?;
        Ok(IrohNodeId {
            transport: wire.transport,
            node_id: wire.node_id,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum IrohTransport {
    Iroh,
}

impl Serialize for IrohTransport {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str("iroh")
    }
}

impl<'de> Deserialize<'de> for IrohTransport {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let text = String::deserialize(deserializer)?;
        if text == "iroh" {
            Ok(IrohTransport::Iroh)
        } else {
            Err(serde::de::Error::custom("invalid iroh transport"))
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IrohKeyBinding {
    pub node_id: IrohNodeId,
    pub peer_key: PeerKey,
}
