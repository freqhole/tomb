//! identity-lifecycle: create an identity and demonstrate the limits of
//! an existing device's signed statement about a proposed second device
//!
//! run with: `cargo run --example identity-lifecycle --features test-utils`

use ed25519_dalek::{Signer, SigningKey};
use uuid::Uuid;

use haruspex::identity::attestation::{
    attestation_message, verify_device_attestation, DeviceAttestation,
};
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

    // the laptop signs a statement about a proposed phone. this is not
    // proof that the phone controls its key or authority to add the phone.
    let phone_key = SigningKey::from_bytes(&[2u8; 32]);
    let phone_node_id = hex::encode(phone_key.verifying_key().to_bytes());

    let message = attestation_message(identity.id, &phone_node_id);
    let signature = hex::encode(laptop_key.sign(&message).to_bytes());
    let attestation = DeviceAttestation {
        identity_id: identity.id,
        new_node_id: phone_node_id.clone(),
        signing_node_id: laptop_node_id.clone(),
        signature,
        signed_at: 1_700_000_100,
    };

    verify_device_attestation(&attestation).expect("attestation signature verifies");
    println!("verified the laptop's signature, not the phone's ownership");
    let mut tampered = attestation.clone();
    tampered.new_node_id = hex::encode(
        SigningKey::from_bytes(&[3u8; 32])
            .verifying_key()
            .to_bytes(),
    );
    assert!(verify_device_attestation(&tampered).is_err());

    // signature verification does not enroll the proposed device.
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
