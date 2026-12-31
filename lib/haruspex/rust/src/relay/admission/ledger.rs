//! one request, one outcome: the authority's pure rule for a request that may arrive directly,
//! through a relay hub, shortened or in full, in any order and more than once. the caller keeps
//! one [`Entry`] per [`Key`] for the whole replay window, commits the entry together with the
//! effect (grant, use or pending knock, and any receipt), and rechecks current authorization
//! before handing back a saved outcome.
//! pure: no store, clock or transport.

use super::request::{Intent, Op, Text};
use crate::identity::PeerKey;

/// what the dedupe is keyed on; the device that signed is not part of it.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct Key {
    pub(crate) authority: PeerKey,
    pub(crate) app: String,
    pub(crate) applicant: PeerKey,
    pub(crate) op: Op,
    pub(crate) id: String,
}

impl Key {
    pub(crate) fn of(intent: &Intent) -> Self {
        Self {
            authority: intent.authority.clone(),
            app: intent.app.clone(),
            applicant: intent.applicant.clone(),
            op: intent.op,
            id: intent.id.clone(),
        }
    }
}

/// the committed disposition of one request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Entry<T> {
    /// [`Intent::fingerprint`] of the request first decided under this key.
    pub(crate) fingerprint: String,
    /// whether any copy so far carried the full text.
    pub(crate) full: bool,
    pub(crate) outcome: T,
}

/// what the authority does with one arriving copy.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Step<T> {
    /// the first copy: run the admission decision, then commit an entry.
    Apply { full: bool },
    /// a copy of a decided request: answer with the saved outcome, no new effect or notice.
    Reuse(T),
    /// the full text for a request decided on a shortened copy: mark the entry full and keep
    /// the text, then answer as `Reuse`.
    Enrich(T),
    /// the same key with a different request, or full text off the commitment: refuse this copy.
    Conflict,
    /// past the signed deadline with nothing decided: refuse, never decide late.
    Expired,
}

/// `shortened` and `text` come from a validated copy; a direct copy is never shortened.
pub(crate) fn reconcile<T: Clone>(
    entry: Option<&Entry<T>>,
    intent: &Intent,
    shortened: bool,
    text: &Text,
    now_ms: u64,
) -> Step<T> {
    if !shortened && text.commitment() != intent.commitment {
        return Step::Conflict;
    }
    decide(
        entry,
        &intent.fingerprint(),
        intent.deadline_ms,
        !shortened,
        now_ms,
    )
}

/// the same rule over a stored entry, for a copy whose text was already checked.
pub(crate) fn decide<T: Clone>(
    entry: Option<&Entry<T>>,
    fingerprint: &str,
    deadline_ms: u64,
    full: bool,
    now_ms: u64,
) -> Step<T> {
    let Some(entry) = entry else {
        return if now_ms >= deadline_ms {
            Step::Expired
        } else {
            Step::Apply { full }
        };
    };
    if entry.fingerprint != fingerprint {
        return Step::Conflict;
    }
    if !entry.full && full {
        return Step::Enrich(entry.outcome.clone());
    }
    Step::Reuse(entry.outcome.clone())
}
