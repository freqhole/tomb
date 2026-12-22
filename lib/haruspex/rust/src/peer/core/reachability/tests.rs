use super::*;
use std::sync::Arc;

use crate::{
    identity::Ed25519Signer,
    peer::{PeerCore, PeerOptions, Transport},
    social::{MemorySocialStore, SenderProfile},
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

#[test]
fn budget_is_per_key_and_global_and_resets_at_one_minute() {
    let mut budget = Budget::default();
    let first = Ed25519Signer::from_seed(&[1; 32]);
    for _ in 0..20 {
        assert!(budget.allow(first.key(), 1));
    }
    assert!(!budget.allow(first.key(), 59_999));
    for index in 2..=10 {
        let sender = Ed25519Signer::from_seed(&[index; 32]);
        for _ in 0..20 {
            assert!(budget.allow(sender.key(), 59_999));
        }
    }
    let other = Ed25519Signer::from_seed(&[11; 32]);
    assert!(!budget.allow(other.key(), 60_000));
    assert_eq!(budget.senders.len(), 10);
    assert!(budget.allow(first.key(), 60_001));
}

#[test]
fn class_uses_the_effective_top_level_type() {
    for (raw, expected) in [
        (
            r#"{"items":[{"type":"heartbeat","text":"} ]"}],"type":"haruspex:relay-items"}"#,
            "relay_items",
        ),
        (
            r#"{"type":"friend-request","ty\u0070e":"hel\u006co"}"#,
            "hello",
        ),
        (
            r#"{"type":"friend-request","type":{"value":"hello"}}"#,
            "other",
        ),
        (r#"[{"type":"hello"}]"#, "other"),
    ] {
        assert_eq!(class(raw.as_bytes()).1, expected);
    }
}

#[tokio::test]
async fn malformed_frames_consume_budget_before_classification() {
    let network = LoopbackNetwork::default();
    let local = Arc::new(Ed25519Signer::from_seed(&[21; 32]));
    let remote = Ed25519Signer::from_seed(&[22; 32]);
    let mut options = PeerOptions::new(
        SenderProfile {
            name: "local".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        Arc::new(MemorySocialStore::new(local.key().clone()).unwrap()),
        Arc::new(network.transport_for(local.key().clone())),
        local.clone(),
        Arc::new(ManualClock::default()),
        Arc::new(SeqIds::new("budget")),
    );
    options.reachability = Reachability::Open;
    let peer = PeerCore::open(options).unwrap();
    let stream = network
        .transport_for(remote.key().clone())
        .dial(local.key())
        .await
        .unwrap();
    for _ in 0..21 {
        stream.send(b"{".to_vec()).await.unwrap();
    }
    stream.close();
    network.settle().await.unwrap();
    let findings = peer.snapshot().await.unwrap().findings;
    assert_eq!(
        findings
            .iter()
            .filter(|finding| finding.code == "inbound_error")
            .count(),
        20
    );
    let dropped = findings
        .iter()
        .find(|finding| finding.code == "reachability_dropped")
        .unwrap();
    assert_eq!(dropped.detail, r#"{"counts":{"unclassified":1}}"#);
}
