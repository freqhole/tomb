//! the hub's count of held admission copies.

use super::*;
use crate::relay::admission::holding::{admit, Admit, Caps, Held};

fn scope(app: &str) -> Scope {
    Scope {
        endpoint: Ed25519Signer::from_seed(&[1; 32]).key().clone(),
        app: app.into(),
    }
}

fn copy(id: usize, app: &str, applicant: u8, expires_at_ms: u64) -> Held {
    Held {
        id: format!("copy-{id}"),
        scope: scope(app),
        applicant: Ed25519Signer::from_seed(&[applicant; 32]).key().clone(),
        expires_at_ms,
    }
}

#[test]
fn four_per_applicant_and_two_hundred_per_app_count_only_live_copies() {
    let caps = Caps::default();
    let mut held: Vec<_> = (0..4)
        .map(|n| copy(n, "necropolis", 41, DEADLINE))
        .collect();
    assert_eq!(
        admit(&held, &copy(4, "necropolis", 41, DEADLINE), caps, NOW),
        Err(Refusal::Quota)
    );
    // another app of the same authority has its own count.
    assert_eq!(
        admit(&held, &copy(4, "garden", 41, DEADLINE), caps, NOW),
        Ok(Admit::New)
    );
    // an expired copy frees its place.
    held[0].expires_at_ms = NOW;
    assert_eq!(
        admit(&held, &copy(4, "necropolis", 41, DEADLINE), caps, NOW),
        Ok(Admit::New)
    );

    let crowd: Vec<_> = (0..200)
        .map(|n| copy(n, "necropolis", 100 + (n / 4) as u8, DEADLINE))
        .collect();
    assert_eq!(
        admit(&crowd, &copy(200, "necropolis", 41, DEADLINE), caps, NOW),
        Err(Refusal::Quota)
    );
    assert_eq!(
        admit(
            &crowd[1..],
            &copy(200, "necropolis", 41, DEADLINE),
            caps,
            NOW
        ),
        Ok(Admit::New)
    );
}

#[test]
fn a_duplicate_is_not_counted_refreshed_or_handed_to_someone_else() {
    let held: Vec<_> = (0..4)
        .map(|n| copy(n, "necropolis", 41, DEADLINE))
        .collect();
    let caps = Caps::default();
    let mut again = copy(3, "necropolis", 41, DEADLINE + 50);
    assert_eq!(admit(&held, &again, caps, NOW), Ok(Admit::Duplicate));
    again.applicant = Ed25519Signer::from_seed(&[43; 32]).key().clone();
    assert_eq!(admit(&held, &again, caps, NOW), Err(Refusal::Binding));
    assert_eq!(
        admit(&held, &copy(3, "garden", 41, DEADLINE), caps, NOW),
        Err(Refusal::Binding)
    );
}

#[test]
fn host_caps_only_tighten() {
    let held = vec![copy(0, "necropolis", 41, DEADLINE)];
    let next = copy(1, "necropolis", 41, DEADLINE);
    assert_eq!(
        admit(&held, &next, Caps::new(1, 4), NOW),
        Err(Refusal::Quota)
    );
    assert_eq!(
        admit(&held, &next, Caps::new(500, 1), NOW),
        Err(Refusal::Quota)
    );
    let held: Vec<_> = (0..4)
        .map(|n| copy(n, "necropolis", 41, DEADLINE))
        .collect();
    assert_eq!(
        admit(
            &held,
            &copy(4, "necropolis", 41, DEADLINE),
            Caps::new(500, 50),
            NOW
        ),
        Err(Refusal::Quota)
    );
}
