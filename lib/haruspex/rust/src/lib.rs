//! haruspex: freqhole auth domain of apps.
//!
//! identity, devices, roles/groups, acl evaluation, webauthn ceremonies, the
//! knock access-request protocol, and the friendz peer protocol. see the
//! repo README for the full design.
//!
//! capabilities own their store traits and sqlite implementations, including
//! identity (`identity`), credentials (`credential`), and the acl evaluator
//! (`acl`) - `effective_role`,
//! the `RoleResolver` seam, `Caller`, and the `on_access_changed` revocation
//! hook - the knock accept side-effect seam (`knock`) - `KnockOutcome` and
//! the `KnockPolicy` trait - the friendz wire protocol (`protocol`),
//! which covers message types, codec, the transport-agnostic
//! `FriendzService`, and gossip digest computation/merge logic - and the
//! auth-flavored subset of the lychgate admin protocol (`lychgate_admin`) - friend
//! crud, admin promote/demote, and profile get/set over the stores above -
//! and, feature-gated off by default like `webauthn`, lan discovery over
//! mdns/dns-sd (`augur`) for finding/resolving nearby freqhole iroh
//! endpoints without needing a relay hop.

// async_trait's macro expansion adds a bare #[must_use] to every trait
// method, which newer clippy flags as redundant on top of the already-
// must_use Pin<Box<dyn Future>> it returns - a known false positive in
// the macro itself, not a real issue in any of this crate's traits.
#![allow(clippy::double_must_use)]

pub mod account;
pub mod acl;
pub mod api;
pub mod auth;
#[cfg(feature = "backup")]
pub mod backup;
pub mod challenge;
pub mod credential;
pub mod device;
pub mod devices;
pub mod error;
pub mod friend;
pub mod group;
pub mod i18n;
pub mod identity;
pub mod inbox;
pub mod invite;
pub mod knock;
pub mod lychgate_admin;
#[cfg(feature = "webauthn")]
pub mod lychgate_host;
pub mod peer;
pub mod pending_remote;
pub mod profile;
pub mod protocol;
pub mod record;
pub mod registration;
pub mod relay;
#[cfg(feature = "seal")]
pub mod seal;
pub mod social;
pub mod sqlite;
pub mod sync;
pub mod version;
pub mod wordlist;

#[cfg(feature = "iroh")]
pub use peer::bootstrap::open_bootstrap;

/// webauthn ceremony handlers and provider boundary. wraps `webauthn-rs`;
/// off by default, see `Cargo.toml`'s `webauthn` feature.
#[cfg(feature = "webauthn")]
pub mod webauthn;

/// lan discovery over mdns/dns-sd for freqhole's family of apps - see
/// `augur/mod.rs`'s own doc comment. off by default, see `Cargo.toml`'s
/// `augur` feature.
#[cfg(feature = "augur")]
pub mod augur;

#[cfg(any(test, feature = "test-utils", feature = "world"))]
pub mod testing;
