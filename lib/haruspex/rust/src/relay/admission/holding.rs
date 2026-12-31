//! the relay hub's count of held admission copies: at most 200 live copies per app (the
//! authority and app resource) and 4 per applicant identity per app, shared by both operations
//! and every device. an exact duplicate is not counted again and never refreshes its expiry or
//! changes owner. the caller checks and inserts in one transaction, and frees a copy's count
//! only when that copy expires or is taken.
//! pure: no store, clock or transport.

use super::{Refusal, Scope};
use crate::identity::PeerKey;

pub(crate) const MAX_PER_APP: usize = 200;
pub(crate) const MAX_PER_APPLICANT: usize = 4;

/// one held copy as the hub counts it. `applicant` is the putting device's resolved identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Held {
    pub(crate) id: String,
    pub(crate) scope: Scope,
    pub(crate) applicant: PeerKey,
    pub(crate) expires_at_ms: u64,
}

/// the hub's caps; a host setting can only tighten the defaults.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Caps {
    per_app: usize,
    per_applicant: usize,
}

impl Default for Caps {
    fn default() -> Self {
        Self::new(MAX_PER_APP, MAX_PER_APPLICANT)
    }
}

impl Caps {
    pub(crate) fn new(per_app: usize, per_applicant: usize) -> Self {
        Self {
            per_app: per_app.min(MAX_PER_APP),
            per_applicant: per_applicant.min(MAX_PER_APPLICANT),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Admit {
    /// store it; it counts from now on.
    New,
    /// already held for the same applicant and app: acknowledge, store nothing.
    Duplicate,
}

/// whether the hub may hold `copy` next to the live copies in `held`.
pub(crate) fn admit(held: &[Held], copy: &Held, caps: Caps, now_ms: u64) -> Result<Admit, Refusal> {
    let live = || held.iter().filter(|other| other.expires_at_ms > now_ms);
    if let Some(other) = live().find(|other| other.id == copy.id) {
        return if other.scope == copy.scope && other.applicant == copy.applicant {
            Ok(Admit::Duplicate)
        } else {
            Err(Refusal::Binding)
        };
    }
    let app = || live().filter(|other| other.scope == copy.scope);
    if app().count() >= caps.per_app
        || app()
            .filter(|other| other.applicant == copy.applicant)
            .count()
            >= caps.per_applicant
    {
        return Err(Refusal::Quota);
    }
    Ok(Admit::New)
}
