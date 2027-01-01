use super::*;
use crate::identity::Ed25519Signer;

mod holding;
mod ledger;
mod request;

const NOW: u64 = 100;
const DEADLINE: u64 = 200;

fn fixture(crypto: &RustCrypto) -> (Ed25519Signer, HpkeKeyPair, Recipient, Delegation) {
    let authority = Ed25519Signer::from_seed(&[1; 32]);
    let keypair = crypto.derive_hpke_keypair(HPKE, &[2; 32]).unwrap();
    let scope = Scope {
        endpoint: authority.key().clone(),
        app: "necropolis".into(),
    };
    let recipient = Recipient {
        scope: scope.clone(),
        suite: SUITE.into(),
        public_key: keypair.public.as_slice().try_into().unwrap(),
        generation: 7,
        valid_until_ms: 300,
    };
    let delegation = Delegation {
        scope,
        relay: Relay {
            app: "nancy-relay".into(),
            key: Ed25519Signer::from_seed(&[3; 32]).key().clone(),
        },
        valid_until_ms: 250,
    };
    (authority, keypair, recipient, delegation)
}

fn selected<'a>(recipient: &'a Recipient, delegation: &Delegation) -> Selection<'a> {
    Selection {
        scope: &recipient.scope,
        recipient: Sha256::digest(recipient.signing_bytes().unwrap()).into(),
        delegation: Sha256::digest(delegation.signing_bytes().unwrap()).into(),
    }
}

fn verify<'a>(
    signer: &Ed25519Signer,
    selection: &'a Selection<'a>,
    recipient: &'a Recipient,
    delegation: &Delegation,
) -> Result<VerifiedBinding<'a>, Refusal> {
    VerifiedBinding::verify(
        selection,
        (recipient, &signer.sign(&recipient.signing_bytes()?)),
        (delegation, &signer.sign(&delegation.signing_bytes()?)),
        NOW,
    )
}

#[test]
fn only_the_exact_current_authority_app_key_and_delegation_verify() {
    let crypto = RustCrypto::default();
    let (authority, _, recipient, delegation) = fixture(&crypto);
    let selection = selected(&recipient, &delegation);
    assert!(verify(&authority, &selection, &recipient, &delegation).is_ok());

    let other = Ed25519Signer::from_seed(&[4; 32]);
    assert_eq!(
        verify(&other, &selection, &recipient, &delegation).err(),
        Some(Refusal::Binding)
    );
    for candidate in [
        Recipient {
            scope: Scope {
                endpoint: other.key().clone(),
                ..recipient.scope.clone()
            },
            ..recipient.clone()
        },
        Recipient {
            scope: Scope {
                app: "Necropolis".into(),
                ..recipient.scope.clone()
            },
            ..recipient.clone()
        },
        Recipient {
            suite: "hpke-pq-1".into(),
            ..recipient.clone()
        },
        Recipient {
            public_key: crypto
                .derive_hpke_keypair(HPKE, &[5; 32])
                .unwrap()
                .public
                .try_into()
                .unwrap(),
            ..recipient.clone()
        },
    ] {
        assert_eq!(
            verify(&authority, &selection, &candidate, &delegation).err(),
            Some(Refusal::Binding)
        );
    }
    for candidate in [
        Delegation {
            scope: Scope {
                app: "other-app-at-same-authority".into(),
                ..delegation.scope.clone()
            },
            ..delegation.clone()
        },
        Delegation {
            relay: Relay {
                app: "different-relay-app".into(),
                ..delegation.relay.clone()
            },
            ..delegation.clone()
        },
        Delegation {
            relay: Relay {
                key: other.key().clone(),
                ..delegation.relay.clone()
            },
            ..delegation.clone()
        },
    ] {
        assert_eq!(
            verify(&authority, &selection, &recipient, &candidate).err(),
            Some(Refusal::Binding)
        );
    }
}

#[test]
fn independently_signed_delegation_and_current_generation_are_required() {
    let crypto = RustCrypto::default();
    let (authority, old_key, recipient, delegation) = fixture(&crypto);
    let old = selected(&recipient, &delegation);
    let recipient_signature = authority.sign(&recipient.signing_bytes().unwrap());
    assert_eq!(
        VerifiedBinding::verify(
            &old,
            (&recipient, &recipient_signature),
            (&delegation, &recipient_signature),
            NOW,
        )
        .err(),
        Some(Refusal::Binding)
    );
    let rotated_key = crypto.derive_hpke_keypair(HPKE, &[6; 32]).unwrap();
    let rotated = Recipient {
        generation: 8,
        public_key: rotated_key.public.as_slice().try_into().unwrap(),
        ..recipient.clone()
    };
    let current = selected(&rotated, &delegation);
    let current_binding = verify(&authority, &current, &rotated, &delegation).unwrap();
    assert_eq!(
        verify(&authority, &current, &recipient, &delegation).err(),
        Some(Refusal::Binding)
    );
    let old_copy = verify(&authority, &old, &recipient, &delegation)
        .unwrap()
        .seal(&crypto, b"waiting", NOW, DEADLINE, NOW)
        .unwrap();
    assert_eq!(
        current_binding.open(&crypto, &rotated_key, &old_copy, NOW),
        Err(Refusal::Frame)
    );
    let current_copy = current_binding
        .seal(&crypto, b"waiting", NOW, DEADLINE, NOW)
        .unwrap();
    assert_eq!(
        current_binding.open(&crypto, &old_key, &current_copy, NOW),
        Err(Refusal::Binding)
    );
}

#[test]
fn purpose_lifetime_and_suite_are_bound_before_open() {
    let crypto = RustCrypto::default();
    let (authority, keypair, recipient, delegation) = fixture(&crypto);
    let selection = selected(&recipient, &delegation);
    let binding = verify(&authority, &selection, &recipient, &delegation).unwrap();
    let sealed = binding
        .seal(&crypto, b"opaque", NOW, DEADLINE, NOW)
        .unwrap();

    for offset in [0, 1, 2, 34] {
        let mut substituted = sealed.clone();
        substituted[offset] ^= 1;
        assert_eq!(binding.check_held(&substituted, NOW), Err(Refusal::Frame));
    }
    let mut extended = sealed.clone();
    extended[HEADER_BYTES - 1] += 1;
    assert_eq!(binding.check_held(&extended, NOW), Ok(()));
    assert_eq!(
        binding.open(&crypto, &keypair, &extended, NOW),
        Err(Refusal::Crypto)
    );
    assert_eq!(binding.check_held(&sealed, DEADLINE), Err(Refusal::Time));
    assert_eq!(
        binding.seal(&crypto, b"opaque", NOW, NOW + MAX_LIFETIME_MS + 1, NOW),
        Err(Refusal::Time)
    );
    let after_delegation = binding.seal(&crypto, b"opaque", NOW, 275, NOW).unwrap();
    assert_eq!(
        binding.check_held(&after_delegation, delegation.valid_until_ms),
        Err(Refusal::Time)
    );

    let (aad, _) = sealed.split_at(HEADER_BYTES);
    let wrong_purpose = crypto
        .hpke_seal(
            HPKE,
            &recipient.public_key,
            b"another-purpose",
            aad,
            b"opaque",
        )
        .unwrap();
    let substituted = [
        aad,
        wrong_purpose.kem_output.as_slice(),
        wrong_purpose.ciphertext.as_slice(),
    ]
    .concat();
    assert_eq!(binding.check_held(&substituted, NOW), Ok(()));
    assert_eq!(
        binding.open(&crypto, &keypair, &substituted, NOW),
        Err(Refusal::Crypto)
    );
}

#[test]
fn full_decoded_seals_obey_the_same_inclusive_limit_at_all_three_boundaries() {
    let crypto = RustCrypto::default();
    let (authority, keypair, recipient, delegation) = fixture(&crypto);
    let selection = selected(&recipient, &delegation);
    let binding = verify(&authority, &selection, &recipient, &delegation).unwrap();
    let header = binding.header(NOW, DEADLINE, NOW).unwrap();

    for (body_len, total_len) in [(16_253, 16_383), (16_254, 16_384), (16_255, 16_385)] {
        let plaintext = vec![b'x'; body_len];
        let attempt = binding.seal(&crypto, &plaintext, NOW, DEADLINE, NOW);
        if total_len <= 16_384 {
            let sealed = attempt.unwrap();
            assert_eq!(sealed.len(), total_len);
            assert_eq!(binding.check_held(&sealed, NOW), Ok(()));
            assert_eq!(binding.open(&crypto, &keypair, &sealed, NOW), Ok(plaintext));
        } else {
            assert_eq!(attempt, Err(Refusal::Size));
            // measure real HPKE bytes at the two inbound boundaries without weakening the sender.
            let sealed = binding.encode(&crypto, &plaintext, &header).unwrap();
            assert_eq!(sealed.len(), total_len);
            assert_eq!(binding.check_held(&sealed, NOW), Err(Refusal::Size));
            assert_eq!(
                binding.open(&crypto, &keypair, &sealed, NOW),
                Err(Refusal::Size)
            );
        }
    }
}
