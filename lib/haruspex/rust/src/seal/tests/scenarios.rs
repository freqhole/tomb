//! the scenarios every suite must pass, the mutation checks (a changed message fails closed with a
//! typed reason), rotation, re-key and state export.

use crate::seal::testing::{allowed, device};
use crate::seal::{
    Device, DeviceRef, DeviceSeed, Envelope, EnvelopeKind, MemorySealStore, Opened, RotationPlan,
    RotationPolicy, Seal, SealError, SealOptions, SealRng, SealStore, RETENTION_EPOCHS,
};
use crate::testing::conformance::seal::run_store_suite;

const SUITES: [&str; 3] = ["mls-pq-1", "mls-1", "mls-pq-2"];
const THREAD: &[u8] = b"thread-0001";
const NOW: u64 = 1_000;

struct Cast {
    alice1: Device,
    alice2: Device,
    bob1: Device,
    everyone: Vec<DeviceRef>,
}

/// alice's two devices and bob's one, in one thread on `suite`, created by alice-1.
fn cast(suite: &str) -> Cast {
    let (alice1, alice2, bob1) = (device(1, "alice"), device(2, "alice"), device(3, "bob"));
    let everyone = allowed(&[&alice1, &alice2, &bob1]);
    alice1.create_thread(suite, THREAD, NOW).unwrap();
    let added = alice1
        .add_devices(
            THREAD,
            &[
                alice2.ticket(suite, NOW).unwrap(),
                bob1.ticket(suite, NOW).unwrap(),
            ],
            &everyone,
            NOW,
        )
        .unwrap();
    for joiner in [&alice2, &bob1] {
        let opened = joiner.open(&added.welcome, &everyone, NOW).unwrap();
        assert_eq!(
            opened,
            Opened::Joined {
                thread: THREAD.to_vec(),
                suite: suite.to_string()
            }
        );
    }
    Cast {
        alice1,
        alice2,
        bob1,
        everyone,
    }
}

fn message(opened: Opened) -> (String, Vec<u8>, DeviceRef) {
    match opened {
        Opened::Message {
            content_type,
            bytes,
            sender,
            ..
        } => (content_type, bytes, sender),
        other => panic!("expected a message, got {other:?}"),
    }
}

#[test]
fn three_devices_read_and_a_removed_device_does_not() {
    for suite in SUITES {
        let c = cast(suite);
        let sent = c
            .alice1
            .seal(THREAD, "haruspex:chat", b"hello from alice-1")
            .unwrap();
        for reader in [&c.alice2, &c.bob1] {
            let (content_type, bytes, sender) =
                message(reader.open(&sent, &c.everyone, NOW).unwrap());
            assert_eq!(
                (content_type.as_str(), bytes.as_slice()),
                ("haruspex:chat", &b"hello from alice-1"[..])
            );
            assert_eq!(&sender, c.alice1.device_ref());
        }

        // the other side can answer, and the content type is the app's own namespace
        let reply = c
            .bob1
            .seal(THREAD, "myapp:playlist-share", &[0, 255, 7])
            .unwrap();
        let (content_type, bytes, sender) =
            message(c.alice2.open(&reply, &c.everyone, NOW).unwrap());
        assert_eq!(
            (content_type.as_str(), bytes.as_slice()),
            ("myapp:playlist-share", &[0u8, 255, 7][..])
        );
        assert_eq!(&sender, c.bob1.device_ref());
        c.alice1.open(&reply, &c.everyone, NOW).unwrap();

        // alice-2 is stolen: alice-1 removes it, bob applies the commit, alice-2 learns it is out
        let removal = c
            .alice1
            .remove_device(THREAD, c.alice2.device_ref())
            .unwrap();
        assert!(
            matches!(
                c.bob1.open(&removal, &c.everyone, NOW),
                Ok(Opened::Commit { epoch: 2, .. })
            ),
            "{suite}"
        );
        assert!(
            matches!(
                c.alice2.open(&removal, &c.everyone, NOW),
                Ok(Opened::Removed { .. })
            ),
            "{suite}"
        );

        let secret = c
            .alice1
            .seal(THREAD, "haruspex:chat", b"after the removal")
            .unwrap();
        let (_, bytes, _) = message(c.bob1.open(&secret, &c.everyone, NOW).unwrap());
        assert_eq!(bytes, b"after the removal");
        assert_eq!(
            c.alice2.open(&secret, &c.everyone, NOW),
            Err(SealError::Removed),
            "{suite}"
        );
        assert_eq!(
            c.alice2.seal(THREAD, "haruspex:chat", b"x").unwrap_err(),
            SealError::Removed
        );
    }
}

#[test]
fn a_changed_envelope_fails_closed() {
    for suite in SUITES {
        let c = cast(suite);
        let sent = c
            .alice1
            .seal(THREAD, "haruspex:chat", b"do not change me")
            .unwrap();
        let bytes = sent.to_bytes();

        // one flipped bit anywhere in the sealed body is refused
        let body_start = bytes.len() - sent.body.len();
        for at in [
            body_start,
            body_start + sent.body.len() / 2,
            bytes.len() - 1,
        ] {
            let mut flipped = bytes.clone();
            flipped[at] ^= 1;
            let result = Envelope::from_bytes(&flipped)
                .and_then(|envelope| c.bob1.open(&envelope, &c.everyone, NOW));
            assert!(
                matches!(
                    result,
                    Err(SealError::Tampered | SealError::MalformedEnvelope | SealError::PastEpoch)
                ),
                "{suite} flipped byte {at}: {result:?}"
            );
        }

        // an unknown suite fails closed
        let mut unknown = sent.clone();
        unknown.suite = "mls-9".into();
        assert_eq!(
            c.bob1.open(&unknown, &c.everyone, NOW),
            Err(SealError::UnknownSuite("mls-9".into()))
        );

        // the envelope names another known suite than the thread's
        let other = SUITES
            .iter()
            .find(|candidate| **candidate != suite)
            .unwrap();
        let mut mismatched = sent.clone();
        mismatched.suite = other.to_string();
        assert!(matches!(
            c.bob1.open(&mismatched, &c.everyone, NOW),
            Err(SealError::SuiteMismatch { .. })
        ));

        // the wrong thread
        let mut wrong = sent.clone();
        wrong.thread = b"thread-0002".to_vec();
        assert_eq!(
            c.bob1.open(&wrong, &c.everyone, NOW),
            Err(SealError::UnknownThread)
        );

        // a truncated or foreign byte string is not an envelope
        assert_eq!(
            Envelope::from_bytes(&bytes[..3]),
            Err(SealError::MalformedEnvelope)
        );
        assert_eq!(Envelope::from_bytes(&[]), Err(SealError::MalformedEnvelope));

        // the unchanged message still opens: nothing above damaged the receiver's state
        assert!(c.bob1.open(&sent, &c.everyone, NOW).is_ok());
    }
}

#[test]
fn a_device_outside_the_allowed_list_is_refused_everywhere() {
    for suite in SUITES {
        let c = cast(suite);
        let mallory = device(9, "mallory");

        // a ticket from a device the device log does not list cannot be added
        let result = c.alice1.add_devices(
            THREAD,
            &[mallory.ticket(suite, NOW).unwrap()],
            &c.everyone,
            NOW,
        );
        assert!(
            matches!(result, Err(SealError::NotAllowed { .. })),
            "{suite}"
        );

        // a sender the log no longer lists is refused even though the group still holds it
        let sent = c.alice2.seal(THREAD, "haruspex:chat", b"hi").unwrap();
        let without_alice2: Vec<_> = c
            .everyone
            .iter()
            .filter(|d| *d != c.alice2.device_ref())
            .cloned()
            .collect();
        assert!(matches!(
            c.bob1.open(&sent, &without_alice2, NOW),
            Err(SealError::NotAllowed { .. })
        ));

        // a welcome whose members are not all allowed is refused
        let carol = device(4, "carol");
        let everyone_and_carol = [c.everyone.clone(), allowed(&[&carol])].concat();
        let added = c
            .alice1
            .add_devices(
                THREAD,
                &[carol.ticket(suite, NOW).unwrap()],
                &everyone_and_carol,
                NOW,
            )
            .unwrap();
        assert!(matches!(
            carol.open(&added.welcome, &c.everyone, NOW),
            Err(SealError::NotAllowed { .. })
        ));
    }
}

#[test]
fn a_ticket_for_another_suite_is_refused() {
    let c = cast("mls-pq-1");
    let carol = device(4, "carol");
    let ticket = carol.ticket("mls-1", NOW).unwrap();
    let result = c.alice1.add_devices(
        THREAD,
        &[ticket],
        &[c.everyone.clone(), allowed(&[&carol])].concat(),
        NOW,
    );
    assert!(matches!(result, Err(SealError::SuiteMismatch { .. })));
    assert_eq!(
        c.alice1.create_thread("mls-9", b"x", NOW),
        Err(SealError::UnknownSuite("mls-9".into()))
    );
    assert_eq!(
        c.alice1.create_thread("mls-1", THREAD, NOW),
        Err(SealError::ThreadExists)
    );
}

#[test]
fn rotating_keys_keeps_the_thread_working_and_drops_old_epochs() {
    for suite in SUITES {
        let c = cast(suite);
        let early = c
            .alice1
            .seal(THREAD, "haruspex:chat", b"sent before any rotation")
            .unwrap();

        // inside the retention window an earlier message is still readable
        let commit = c.alice1.rotate(THREAD, NOW + 1).unwrap();
        assert!(matches!(
            c.bob1.open(&commit, &c.everyone, NOW),
            Ok(Opened::Commit { epoch: 2, .. })
        ));
        assert!(matches!(
            c.alice2.open(&commit, &c.everyone, NOW),
            Ok(Opened::Commit { epoch: 2, .. })
        ));
        assert!(
            c.bob1.open(&early, &c.everyone, NOW).is_ok(),
            "{suite}: one epoch back is within the window"
        );

        // past it the keys are gone: forward secrecy for the old epoch
        let early_for_alice2 = early.clone();
        for round in 0..RETENTION_EPOCHS + 1 {
            let commit = c.alice1.rotate(THREAD, NOW + 2 + round as u64).unwrap();
            c.alice2.open(&commit, &c.everyone, NOW).unwrap();
        }
        assert_eq!(
            c.alice2.open(&early_for_alice2, &c.everyone, NOW),
            Err(SealError::PastEpoch),
            "{suite}"
        );
    }
}

#[test]
fn a_classical_thread_moves_to_the_current_suite() {
    let old_suite = "mls-1";
    let c = cast(old_suite);
    let policy = RotationPolicy::new(7 * 86_400_000, true);
    assert_eq!(
        c.alice1.plan(THREAD, &policy, NOW).unwrap(),
        RotationPlan::Rekey { to: "mls-pq-1" }
    );

    let new_thread = b"thread-0001-pq".to_vec();
    let tickets = [
        c.alice2.ticket("mls-pq-1", NOW).unwrap(),
        c.bob1.ticket("mls-pq-1", NOW).unwrap(),
    ];
    let moved = c
        .alice1
        .rekey(
            THREAD,
            "mls-pq-1",
            &new_thread,
            &tickets,
            &c.everyone,
            NOW + 5,
        )
        .unwrap();

    for member in [&c.alice2, &c.bob1] {
        let (content_type, bytes, _) =
            message(member.open(&moved.notice, &c.everyone, NOW).unwrap());
        assert_eq!(
            (content_type.as_str(), bytes.as_slice()),
            ("haruspex:seal-rekey", new_thread.as_slice())
        );
        let joined = member.open(&moved.welcome, &c.everyone, NOW + 6).unwrap();
        assert_eq!(
            joined,
            Opened::Joined {
                thread: new_thread.clone(),
                suite: "mls-pq-1".into()
            }
        );
        assert_eq!(
            member.thread_meta(THREAD).unwrap().superseded_by.as_deref(),
            Some(new_thread.as_slice())
        );
        assert_eq!(
            member.plan(THREAD, &policy, NOW + 7).unwrap(),
            RotationPlan::Keep,
            "a superseded thread is left alone"
        );
        assert_eq!(
            member.plan(&new_thread, &policy, NOW + 7).unwrap(),
            RotationPlan::Keep
        );
    }

    let sent = c
        .bob1
        .seal(&new_thread, "haruspex:chat", b"on the new thread")
        .unwrap();
    assert_eq!(sent.suite, "mls-pq-1");
    assert_eq!(
        message(c.alice1.open(&sent, &c.everyone, NOW).unwrap()).1,
        b"on the new thread"
    );
}

#[test]
fn a_post_quantum_generation_moves_to_the_next() {
    let c = cast("mls-pq-1");
    let new_thread = b"thread-0001-g2".to_vec();
    let tickets = [
        c.alice2.ticket("mls-pq-2", NOW).unwrap(),
        c.bob1.ticket("mls-pq-2", NOW).unwrap(),
    ];
    let moved = c
        .alice1
        .rekey(THREAD, "mls-pq-2", &new_thread, &tickets, &c.everyone, NOW)
        .unwrap();
    for member in [&c.alice2, &c.bob1] {
        member.open(&moved.notice, &c.everyone, NOW).unwrap();
        assert_eq!(
            member.open(&moved.welcome, &c.everyone, NOW).unwrap(),
            Opened::Joined {
                thread: new_thread.clone(),
                suite: "mls-pq-2".into()
            }
        );
    }
}

#[test]
fn a_device_that_missed_a_commit_says_so() {
    for suite in SUITES {
        let c = cast(suite);
        let commit = c.alice1.rotate(THREAD, NOW + 1).unwrap();
        c.bob1.open(&commit, &c.everyone, NOW).unwrap();
        let sent = c
            .alice1
            .seal(THREAD, "haruspex:chat", b"sent after the rotation")
            .unwrap();
        // alice-2 never saw the commit: it is behind, not tampered with
        assert_eq!(
            c.alice2.open(&sent, &c.everyone, NOW),
            Err(SealError::Behind),
            "{suite}"
        );
        // given the missing commit it catches up and can read the same message
        c.alice2.open(&commit, &c.everyone, NOW).unwrap();
        assert!(c.alice2.open(&sent, &c.everyone, NOW).is_ok(), "{suite}");
    }
}

#[test]
fn a_duplicate_delivery_is_refused_not_read_twice() {
    for suite in SUITES {
        let c = cast(suite);
        let sent = c.alice1.seal(THREAD, "haruspex:chat", b"once").unwrap();
        assert!(c.bob1.open(&sent, &c.everyone, NOW).is_ok());
        assert_eq!(
            c.bob1.open(&sent, &c.everyone, NOW),
            Err(SealError::AlreadyOpened),
            "{suite}"
        );
    }
}

#[tokio::test]
async fn state_survives_an_export_and_a_restart() {
    for suite in SUITES {
        let c = cast(suite);
        let snapshot = c.bob1.export_state();

        let restarted = device(3, "bob");
        restarted.import_state(&snapshot).unwrap();
        assert_eq!(restarted.thread_meta(THREAD).unwrap().suite, suite);
        let sent = c
            .alice1
            .seal(THREAD, "haruspex:chat", b"after the restart")
            .unwrap();
        assert_eq!(
            message(restarted.open(&sent, &c.everyone, NOW).unwrap()).1,
            b"after the restart"
        );

        // a device with no state knows no thread
        let blank = device(3, "bob");
        assert_eq!(
            blank.open(&sent, &c.everyone, NOW),
            Err(SealError::UnknownThread)
        );
        assert_eq!(
            blank.import_state(&snapshot[..snapshot.len() - 1]),
            Err(SealError::MalformedEnvelope)
        );

        let store = MemorySealStore::default();
        store.save("bob", &snapshot, NOW).await.unwrap();
        assert_eq!(store.load("bob").await.unwrap(), Some(snapshot));
    }
}

#[test]
fn the_welcome_grows_with_the_group() {
    // sizes to report: a relay holds a welcome, and the relay payload cap is 16 KiB today
    for suite in ["mls-1", "mls-pq-1"] {
        let mut sizes = Vec::new();
        for members in [2usize, 3, 5, 10, 20] {
            let creator = device(1, "alice");
            let others: Vec<Device> = (0..members - 1)
                .map(|n| device(10 + n as u8, "friend"))
                .collect();
            let everyone = [
                vec![creator.device_ref().clone()],
                others.iter().map(|d| d.device_ref().clone()).collect(),
            ]
            .concat();
            creator.create_thread(suite, THREAD, NOW).unwrap();
            let tickets: Vec<_> = others
                .iter()
                .map(|d| d.ticket(suite, NOW).unwrap())
                .collect();
            let added = creator
                .add_devices(THREAD, &tickets, &everyone, NOW)
                .unwrap();
            sizes.push((
                members,
                added.welcome.to_bytes().len(),
                added.commit.to_bytes().len(),
                tickets[0].to_bytes().len(),
            ));
        }
        println!("{suite}: (members, welcome bytes, add commit bytes, one ticket bytes) {sizes:?}");
        assert!(
            sizes.windows(2).all(|pair| pair[1].1 > pair[0].1),
            "{suite}: the welcome grows with the group"
        );
    }
}

#[tokio::test]
async fn the_memory_store_passes_the_conformance_suite() {
    run_store_suite(&MemorySealStore::default()).await;
}

#[test]
fn a_state_past_the_cap_is_refused_with_a_typed_error() {
    let me = || DeviceSeed {
        seed: [7; 32],
        identity: "alice".into(),
    };
    let capped = SealOptions {
        max_state_bytes: 64,
        ..SealOptions::default()
    };
    let effects = Seal::new(None, me(), capped, SealRng::Provider)
        .unwrap()
        .tick(NOW);
    assert_eq!(effects.errors, [SealError::StateTooLarge]);
    assert!(effects.state.is_none() && effects.ask.is_empty());
    let effects = Seal::new(None, me(), SealOptions::default(), SealRng::Provider)
        .unwrap()
        .tick(NOW);
    assert!(effects.errors.is_empty() && effects.state.is_some());
}

#[test]
fn a_device_key_is_the_credentials_key() {
    let a = device(1, "alice");
    let b = device(1, "alice");
    assert_eq!(
        a.device_ref(),
        b.device_ref(),
        "the same seed is the same device"
    );
    assert!(a.device_ref().device.starts_with("ed25519-v1:"));
    assert_ne!(device(2, "alice").device_ref(), a.device_ref());
    let kind = EnvelopeKind::Application;
    assert_eq!(
        Envelope::from_bytes(&Envelope::new("mls-1", b"t", kind, vec![1, 2]).to_bytes())
            .unwrap()
            .kind,
        kind
    );
}
