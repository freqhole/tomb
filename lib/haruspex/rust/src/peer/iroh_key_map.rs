use crate::identity::{
    foundation::{IrohTransport, KeyScheme},
    peer_key_from_legacy_iroh_node_id, IrohNodeId, LegacyIrohMigrationFact, PeerKey,
};
use iroh::PublicKey;

struct NodeKeyScheme {
    peer_key_scheme: KeyScheme,
    from_node_id: fn(&PublicKey) -> Option<PeerKey>,
    to_node_id: fn(&PeerKey) -> Option<PublicKey>,
}

const NODE_KEY_SCHEMES: &[NodeKeyScheme] = &[NodeKeyScheme {
    peer_key_scheme: KeyScheme::Ed25519V1,
    from_node_id: peer_key_from_iroh_node_id,
    to_node_id: iroh_node_id_from_peer_key,
}];

/// add one row here for each node-key scheme; use signed bind if the transport
/// node key and device key are no longer the same key.
pub(super) fn peer_key_from_node_id(node_id: &str) -> Option<PeerKey> {
    let node_id = node_id.parse::<PublicKey>().ok()?;
    NODE_KEY_SCHEMES.iter().find_map(|scheme| {
        let key = (scheme.from_node_id)(&node_id)?;
        (key.scheme == scheme.peer_key_scheme).then_some(key)
    })
}

pub(super) fn node_id_from_peer_key(peer_key: &PeerKey) -> Option<PublicKey> {
    NODE_KEY_SCHEMES.iter().find_map(|scheme| {
        if peer_key.scheme != scheme.peer_key_scheme {
            return None;
        }
        (scheme.to_node_id)(peer_key)
    })
}

fn peer_key_from_iroh_node_id(node_id: &PublicKey) -> Option<PeerKey> {
    let node_id = IrohNodeId {
        transport: IrohTransport::Iroh,
        node_id: node_id.to_string(),
    };
    peer_key_from_legacy_iroh_node_id(&node_id, &LegacyIrohMigrationFact::LegacyEd25519V1Verified)
        .ok()
}

fn iroh_node_id_from_peer_key(peer_key: &PeerKey) -> Option<PublicKey> {
    let canonical = peer_key.canonical_text().ok()?;
    let (_, node_id) = canonical.split_once(':')?;
    node_id.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::Ed25519Signer;

    #[test]
    fn node_key_mapping_round_trips_and_rejects_unknown_schemes_and_formats() {
        let signer = Ed25519Signer::from_seed(&[7; 32]);
        let peer_key = signer.key().clone();
        let node_id = node_id_from_peer_key(&peer_key).unwrap();

        assert_eq!(peer_key_from_node_id(&node_id.to_string()), Some(peer_key));
        assert!(peer_key_from_node_id("not a node id").is_none());
        assert!(node_id_from_peer_key(&PeerKey {
            scheme: KeyScheme::Unknown {
                id: "future-key".to_owned(),
                version: 1,
                wire_name: "future-key-v1".to_owned(),
            },
            public_key: vec![1, 2, 3],
        })
        .is_none());
    }
}
