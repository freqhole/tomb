//! one request, one outcome, whichever copy arrives first.

use super::*;
use crate::relay::admission::{
    ledger::{reconcile, Entry, Step},
    request::{Intent, Op, Text},
};

fn key(seed: u8) -> PeerKey {
    Ed25519Signer::from_seed(&[seed; 32]).key().clone()
}

fn full() -> Text {
    Text {
        card: None,
        message: "hi, it is fritzi. may i paint on the wall?".into(),
    }
}

fn shortened() -> Text {
    Text {
        card: None,
        message: "hi, it is fritzi.".into(),
    }
}

fn intent() -> Intent {
    Intent {
        v: 1,
        id: "outbox-1".into(),
        authority: key(1),
        app: "necropolis".into(),
        op: Op::Knock,
        role: Some(crate::acl::Role::Member),
        code: None,
        applicant: key(41),
        device: key(41),
        deadline_ms: DEADLINE,
        commitment: full().commitment(),
    }
}

/// runs copies in order against one ledger entry; returns each step.
fn deliver(copies: &[(bool, Text)], now: u64) -> Vec<Step<&'static str>> {
    let mut entry: Option<Entry<&'static str>> = None;
    copies
        .iter()
        .map(|(short, text): &(bool, Text)| {
            let step = reconcile(entry.as_ref(), &intent(), *short, text, now);
            match &step {
                Step::Apply { full } => {
                    entry = Some(Entry {
                        fingerprint: intent().fingerprint(),
                        full: *full,
                        outcome: "pending",
                    })
                }
                Step::Enrich(_) => entry.as_mut().unwrap().full = true,
                _ => {}
            }
            step
        })
        .collect()
}

#[test]
fn shortened_and_full_copies_in_either_order_have_one_outcome() {
    assert_eq!(
        deliver(
            &[(true, shortened()), (false, full()), (true, shortened())],
            NOW
        ),
        [
            Step::Apply { full: false },
            Step::Enrich("pending"),
            Step::Reuse("pending"),
        ]
    );
    assert_eq!(
        deliver(
            &[(false, full()), (true, shortened()), (false, full())],
            NOW
        ),
        [
            Step::Apply { full: true },
            Step::Reuse("pending"),
            Step::Reuse("pending"),
        ]
    );
}

#[test]
fn a_changed_request_under_the_same_id_or_text_off_the_commitment_is_refused() {
    let entry = Entry {
        fingerprint: intent().fingerprint(),
        full: true,
        outcome: "pending",
    };
    let changed = |change: &dyn Fn(&mut Intent)| {
        let mut intent = intent();
        change(&mut intent);
        reconcile(Some(&entry), &intent, true, &shortened(), NOW)
    };
    assert_eq!(changed(&|i| i.deadline_ms += 1), Step::Conflict);
    assert_eq!(
        changed(&|i| i.role = Some(crate::acl::Role::Admin)),
        Step::Conflict
    );
    assert_eq!(
        changed(&|i| i.commitment = shortened().commitment()),
        Step::Conflict
    );
    // another linked device resending the same request is the same request.
    assert_eq!(changed(&|i| i.device = key(60)), Step::Reuse("pending"));
    assert_eq!(
        reconcile(Some(&entry), &intent(), false, &shortened(), NOW),
        Step::Conflict
    );
    assert_eq!(
        reconcile::<&str>(None, &intent(), false, &shortened(), NOW),
        Step::Conflict
    );
}

#[test]
fn nothing_is_decided_at_or_after_the_deadline_but_a_saved_outcome_is_kept() {
    assert_eq!(deliver(&[(true, shortened())], DEADLINE), [Step::Expired]);
    let entry = Entry {
        fingerprint: intent().fingerprint(),
        full: true,
        outcome: "joined",
    };
    assert_eq!(
        reconcile(Some(&entry), &intent(), false, &full(), DEADLINE),
        Step::Reuse("joined")
    );
}
