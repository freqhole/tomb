//! the suite registry: one line per suite, so a new algorithm or wire generation is one more
//! entry, never a new `match` arm. a suite string names an mls ciphersuite and a **wire
//! generation**: when the library changes what goes on the wire for the same algorithm, the
//! generation (and so the string) changes, and threads on the old one are re-keyed.

use openmls::prelude::Ciphersuite;

use super::error::SealError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum SuiteStatus {
    /// what new threads are created on.
    Current,
    /// still accepted, and still a valid target for a re-key.
    Supported,
    /// refused for new threads and re-keyed away from; kept only so old state can be recognized.
    Retired,
}

#[derive(Debug, Clone, Copy)]
#[non_exhaustive]
pub struct SuiteInfo {
    pub id: &'static str,
    pub ciphersuite: Ciphersuite,
    pub generation: u16,
    pub status: SuiteStatus,
}

/// the library that produced the state; stored on every thread so a library upgrade that changes
/// the wire is noticed and the thread re-keyed.
pub const LIBRARY: &str = "openmls-0.10.0";

pub const SUITES: &[SuiteInfo] = &[
    SuiteInfo {
        id: "mls-pq-1",
        ciphersuite: Ciphersuite::MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519,
        generation: 1,
        status: SuiteStatus::Current,
    },
    SuiteInfo {
        id: "mls-1",
        ciphersuite: Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519,
        generation: 1,
        status: SuiteStatus::Supported,
    },
    // stands in for a future wire generation of the post-quantum suite, so the re-key path from
    // one pq suite to another is exercised before it is needed.
    SuiteInfo {
        id: "mls-pq-2",
        ciphersuite: Ciphersuite::MLS_128_MLKEM768_AES256GCM_SHA384_Ed25519,
        generation: 2,
        status: SuiteStatus::Supported,
    },
];

pub fn lookup(id: &str) -> Result<&'static SuiteInfo, SealError> {
    SUITES
        .iter()
        .find(|suite| suite.id == id)
        .ok_or_else(|| SealError::UnknownSuite(id.to_string()))
}

/// the suite new threads are created on.
pub fn current() -> &'static SuiteInfo {
    SUITES
        .iter()
        .find(|suite| suite.status == SuiteStatus::Current)
        .expect("the registry has a current suite")
}

/// a suite a new thread may be created on.
pub fn creatable(id: &str) -> Result<&'static SuiteInfo, SealError> {
    let suite = lookup(id)?;
    match suite.status {
        SuiteStatus::Retired => Err(SealError::UnknownSuite(id.to_string())),
        _ => Ok(suite),
    }
}
