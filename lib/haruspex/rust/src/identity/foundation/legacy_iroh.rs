use super::{IrohNodeId, IrohTransport, KeyScheme, PeerKey};

pub enum LegacyIrohMigrationFact {
    LegacyEd25519V1Verified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyIrohMigrationError {
    InvalidNodeId,
    MigrationFactNotApplicable,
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
    if node_id.transport != IrohTransport::Iroh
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
