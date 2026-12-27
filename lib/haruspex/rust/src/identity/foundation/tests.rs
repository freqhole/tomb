use serde_json;

use super::{
    legacy_friend_record_id, peer_key_friend_record_id, peer_key_from_legacy_iroh_node_id,
    Endpoint, EndpointKind, IrohNodeId, IrohTransport, KeyScheme, LegacyIrohMigrationFact, PeerKey,
    PeerKeyError, PeerKeyStatus, SuiteError, SuiteId, SuiteRef,
};

fn ed_key(byte: u8) -> PeerKey {
    PeerKey {
        scheme: KeyScheme::Ed25519V1,
        public_key: vec![byte; 32],
    }
}

#[test]
fn known_ed25519_round_trips() {
    let key = ed_key(0x2a);
    let text = key.canonical_text().unwrap();
    assert_eq!(text, format!("ed25519-v1:{}", "2a".repeat(32)));
    assert_eq!(PeerKey::parse(&text).unwrap(), key);
}

#[test]
fn peer_key_accepts_bare_padded_and_uppercase_hex() {
    let canonical = format!("ed25519-v1:{}", "ab".repeat(32));
    for text in [
        canonical.clone(),
        "AB".repeat(32),
        format!(" \ned25519-v1:{} ", "AB".repeat(32)),
        format!(" \t{} \n", "ab".repeat(32)),
    ] {
        let key = PeerKey::parse(&text).unwrap();
        assert_eq!(key.canonical_text().unwrap(), canonical);
        assert_eq!(PeerKey::parse(&key.canonical_text().unwrap()).unwrap(), key);
        assert_eq!(
            serde_json::to_string(&key).unwrap(),
            format!("\"{canonical}\"")
        );
    }
    assert!(PeerKey::parse(&"a".repeat(63)).is_err());
    assert!(PeerKey::parse(&"g".repeat(64)).is_err());
    assert!(PeerKey::parse(&format!("unknown:{}", "ab".repeat(32))).is_err());
}

#[test]
fn known_p256_shape_is_checked() {
    let mut bytes = vec![0u8; 65];
    bytes[0] = 0x04;
    let key = PeerKey {
        scheme: KeyScheme::P256V1,
        public_key: bytes,
    };
    assert!(key.canonical_text().is_ok());

    let mut bad_prefix = key.clone();
    bad_prefix.public_key[0] = 0x05;
    assert_eq!(
        bad_prefix.canonical_text(),
        Err(PeerKeyError::InvalidEncoding)
    );
    assert_eq!(
        PeerKey::parse("p256-v1:05"),
        Err(PeerKeyError::InvalidLength)
    );
}

#[test]
fn invalid_encodings_are_rejected() {
    for text in [
        "ed25519-v1:aa",
        "ed25519-v1:AA",
        "ed25519-v1:0",
        "ed25519-v1:",
        "ed25519-v1:gg",
        "ED25519-v1:aa",
        "ed25519:v1",
        "ed25519-v1:aa:bb",
    ] {
        assert!(PeerKey::parse(text).is_err(), "{text}");
    }
}

#[test]
fn unknown_scheme_round_trips_and_is_not_authorized() {
    let key = PeerKey {
        scheme: KeyScheme::Unknown {
            id: "ml-dsa-65".to_string(),
            version: 1,
            wire_name: "ml-dsa-65-v1".to_string(),
        },
        public_key: vec![1, 2, 3],
    };
    let text = key.canonical_text().unwrap();
    assert_eq!(text, "ml-dsa-65-v1:010203");
    assert_eq!(PeerKey::parse(&text).unwrap(), key);
    assert_eq!(
        serde_json::from_str::<PeerKey>(&serde_json::to_string(&key).unwrap()).unwrap(),
        key
    );

    let mismatch = PeerKey {
        scheme: KeyScheme::Unknown {
            id: "ml-dsa-65".to_string(),
            version: 2,
            wire_name: "ml-dsa-65-v1".to_string(),
        },
        public_key: vec![1],
    };
    assert_eq!(mismatch.canonical_text(), Err(PeerKeyError::InvalidScheme));
}

#[test]
fn unknown_key_scheme_rejects_known_tokens() {
    for (id, wire_name, bytes) in [
        ("ed25519", "ed25519-v1", vec![0; 32]),
        ("p256", "p256-v1", {
            let mut bytes = vec![0; 65];
            bytes[0] = 4;
            bytes
        }),
    ] {
        let mut key = PeerKey {
            scheme: KeyScheme::Unknown {
                id: id.to_string(),
                version: 1,
                wire_name: wire_name.to_string(),
            },
            public_key: bytes,
        };
        assert_eq!(key.canonical_text(), Err(PeerKeyError::InvalidScheme));
        assert!(serde_json::to_string(&key).is_err());
        assert_eq!(
            peer_key_friend_record_id(&key),
            Err(PeerKeyError::InvalidScheme)
        );
        key.public_key = vec![1];
        assert_eq!(key.canonical_text(), Err(PeerKeyError::InvalidScheme));
        key.public_key.clear();
        assert_eq!(key.canonical_text(), Err(PeerKeyError::InvalidScheme));
    }
}

#[test]
fn suites_preserve_known_and_unknown_pairs() {
    assert_eq!(SuiteId::Ed25519V1.canonical_id(), Some(("ed25519-v1", 1)));
    assert_eq!(
        SuiteId::parse("sha256-v1", 1).suite_ref().unwrap(),
        super::SuiteRef {
            id: "sha256-v1".to_string(),
            version: 1,
        }
    );
    assert_eq!(
        SuiteId::parse("future-thing-v2", 7),
        SuiteId::Unknown {
            id: "future-thing-v2".to_string(),
            version: 7,
        }
    );
}

#[test]
fn suite_refs_round_trip_and_reject_known_pair_collisions() {
    for suite in [
        SuiteId::Ed25519V1,
        SuiteId::P256V1,
        SuiteId::Aes256GcmV1,
        SuiteId::HkdfSha256V1,
        SuiteId::P256EcdhHkdfSha256V1,
        SuiteId::Sha256V1,
    ] {
        let wire = suite.suite_ref().unwrap();
        let json = serde_json::to_value(&wire).unwrap();
        assert_eq!(
            json,
            serde_json::json!({"id": wire.id, "version": wire.version})
        );
        let decoded: SuiteRef = serde_json::from_value(json).unwrap();
        assert_eq!(decoded, wire);
        assert_eq!(SuiteId::parse(&decoded.id, decoded.version), suite);
        assert_eq!(
            SuiteId::Unknown {
                id: wire.id.clone(),
                version: wire.version,
            }
            .suite_ref(),
            Err(SuiteError::KnownPairAsUnknown)
        );
        let other_version = SuiteId::Unknown {
            id: wire.id,
            version: 2,
        };
        let other_ref = other_version.suite_ref().unwrap();
        assert_eq!(
            SuiteId::parse(&other_ref.id, other_ref.version),
            other_version
        );
    }

    let suite = SuiteId::Unknown {
        id: "future-suite".to_string(),
        version: 7,
    };
    let wire = suite.suite_ref().unwrap();
    let decoded: SuiteRef = serde_json::from_str(&serde_json::to_string(&wire).unwrap()).unwrap();
    assert_eq!(decoded, wire);
    assert_eq!(SuiteId::parse(&decoded.id, decoded.version), suite);
    assert!(
        serde_json::from_str::<SuiteRef>(r#"{"id":"sha256-v1","version":1,"extra":true}"#).is_err()
    );
}

#[test]
fn endpoints_round_trip_known_and_unknown_kinds() {
    for (text, kind) in [
        ("iroh", EndpointKind::Iroh),
        ("https", EndpointKind::Https),
        ("dns", EndpointKind::Dns),
        ("hub", EndpointKind::Hub),
        (
            "mesh-plus",
            EndpointKind::Unknown {
                wire_name: "mesh-plus".to_string(),
            },
        ),
    ] {
        let endpoint = Endpoint {
            kind,
            address: "example.test".to_string(),
        };
        let json = serde_json::to_string(&endpoint).unwrap();
        let parsed: Endpoint = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, endpoint);
        assert!(json.contains(&format!("\"kind\":\"{text}\"")));
    }

    assert!(
        serde_json::from_str::<Endpoint>(r#"{"kind":"iroh","address":"x","extra":true}"#).is_err()
    );
}

#[test]
fn unknown_endpoint_kind_rejects_known_names() {
    for wire_name in ["iroh", "https", "dns", "hub"] {
        let kind = EndpointKind::Unknown {
            wire_name: wire_name.to_string(),
        };
        assert!(serde_json::to_string(&kind).is_err());
        assert!(serde_json::to_string(&Endpoint {
            kind,
            address: "example.test".to_string(),
        })
        .is_err());
    }
}

#[test]
fn iroh_node_id_serializes_exactly() {
    let node = IrohNodeId {
        transport: IrohTransport::Iroh,
        node_id: "ab".repeat(32),
    };
    assert_eq!(
        serde_json::to_value(&node).unwrap(),
        serde_json::json!({"transport":"iroh","node_id":"abababababababababababababababababababababababababababababababab"})
    );
    assert!(serde_json::from_str::<IrohNodeId>(r#"{"transport":"other","node_id":"ab"}"#).is_err());
    assert!(serde_json::from_str::<IrohNodeId>(
        r#"{"transport":"iroh","node_id":"ab","extra":true}"#
    )
    .is_err());
}

#[test]
fn legacy_conversion_requires_exact_fact_and_node_id() {
    let valid = IrohNodeId {
        transport: IrohTransport::Iroh,
        node_id: "ab".repeat(32),
    };
    assert_eq!(
        peer_key_from_legacy_iroh_node_id(
            &valid,
            &LegacyIrohMigrationFact::LegacyEd25519V1Verified
        )
        .unwrap(),
        ed_key(0xab)
    );

    let uppercase = IrohNodeId {
        transport: IrohTransport::Iroh,
        node_id: "AB".repeat(32),
    };
    assert_eq!(
        peer_key_from_legacy_iroh_node_id(
            &uppercase,
            &LegacyIrohMigrationFact::LegacyEd25519V1Verified
        )
        .unwrap(),
        ed_key(0xab)
    );
    let other = IrohNodeId {
        transport: IrohTransport::Iroh,
        node_id: format!("future-v1:{}", "ab".repeat(27)),
    };
    assert!(peer_key_from_legacy_iroh_node_id(
        &other,
        &LegacyIrohMigrationFact::LegacyEd25519V1Verified
    )
    .is_err());
}

#[test]
fn stable_record_ids_and_peer_status_round_trip() {
    let node = IrohNodeId {
        transport: IrohTransport::Iroh,
        node_id: "a".repeat(64),
    };
    assert_eq!(
        legacy_friend_record_id(&node),
        format!("legacy:{}", "61".repeat(64))
    );

    let key = ed_key(0x11);
    let record_id = peer_key_friend_record_id(&key).unwrap();
    assert!(record_id.starts_with("peer:"));
    assert_eq!(record_id.len(), "peer:".len() + 64);

    assert_eq!(
        serde_json::to_string(&PeerKeyStatus::Resolved).unwrap(),
        "\"resolved\""
    );
    assert_eq!(
        serde_json::to_string(&PeerKeyStatus::Unresolved).unwrap(),
        "\"unresolved\""
    );
}

#[test]
fn sha256_helper_is_stable() {
    assert_eq!(
        super::sha256_v1(b"hello"),
        [
            0x2c, 0xf2, 0x4d, 0xba, 0x5f, 0xb0, 0xa3, 0x0e, 0x26, 0xe8, 0x3b, 0x2a, 0xc5, 0xb9,
            0xe2, 0x9e, 0x1b, 0x16, 0x1e, 0x5c, 0x1f, 0xa7, 0x42, 0x5e, 0x73, 0x04, 0x33, 0x62,
            0x93, 0x8b, 0x98, 0x24,
        ]
    );
}
