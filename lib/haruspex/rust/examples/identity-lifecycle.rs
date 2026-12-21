//! identity-lifecycle: create an identity, register a device, and show
//! that a second device stays unlinked until it is registered
//!
//! run with: `cargo run --example identity-lifecycle --features test-utils`

use ed25519_dalek::SigningKey;
use uuid::Uuid;

use haruspex::identity::IdentityStore;
use haruspex::identity::{DeviceNode, Identity};
use haruspex::testing::{identity_store, open_in_memory};

#[tokio::main]
async fn main() {
    let pool = open_in_memory().await;
    let identities = identity_store(&pool);

    let identity = identities
        .upsert_identity(Identity {
            id: Uuid::new_v4(),
            username: Some("alice".to_string()),
            created_at: 1_700_000_000,
            metadata: None,
            deleted_at: None,
        })
        .await
        .expect("create identity");
    println!(
        "created identity {} (username: {:?})",
        identity.id, identity.username
    );

    // fixed keys are test fixtures only; never use them for real devices.
    let laptop_key = SigningKey::from_bytes(&[1u8; 32]);
    let laptop_node_id = hex::encode(laptop_key.verifying_key().to_bytes());
    identities
        .add_device(DeviceNode {
            identity_id: identity.id,
            node_id: laptop_node_id.clone(),
            instance_name: Some("alice's laptop".to_string()),
            created_at: 1_700_000_000,
            last_seen_at: 1_700_000_000,
            deleted_at: None,
        })
        .await
        .expect("register laptop device");
    println!("registered device: {laptop_node_id} (alice's laptop)");

    // a proposed phone key that was never registered does not resolve.
    let phone_key = SigningKey::from_bytes(&[2u8; 32]);
    let phone_node_id = hex::encode(phone_key.verifying_key().to_bytes());

    let resolved = identities
        .identities_for(&[laptop_node_id.clone(), phone_node_id.clone()])
        .await
        .expect("batch resolve");
    assert_eq!(resolved.len(), 1);
    assert_eq!(
        resolved.get(&laptop_node_id).map(|item| item.id),
        Some(identity.id)
    );
    assert!(!resolved.contains_key(&phone_node_id));

    let devices = identities
        .devices_for_identity(identity.id)
        .await
        .expect("list devices");
    println!(
        "identity {} now has {} device(s)",
        identity.id,
        devices.len()
    );
    assert_eq!(devices.len(), 1);

    println!("identity lifecycle complete: the proposed device remains unlinked");
}
