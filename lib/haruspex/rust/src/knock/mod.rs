//! knock records, persistence and acceptance policies.
//!
//! the store owns the knock record itself (scope, dedup, decision log);
//! acceptance policies define what happens when a responder decides to
//! accept one - tomb's "create user with role", skein's "write acl entry",
//! and playlistz's "store grant" are all `KnockPolicy` implementations of
//! the same seam.
//!
//! # auto-accept expressibility
//!
//! use the `decision::accept` flow with the app's `KnockPolicy` for both
//! automatic and manual acceptance. the app-specific admission check
//! decides whether to invoke that flow; auto-accept does not need a separate
//! sequence of store and policy calls. this guidance is preparatory: the
//! flow's release-on-error behavior is not yet safe to treat as deployment
//! ready.
//!
//! playlistz's rule ("prior explicit grant on a collaborative resource ->
//! auto-accept a knock for a related resource") is expressible this way:
//! before leaving a new resource-scoped knock pending, the dispatcher calls
//! `AclEvaluator::effective_role` for the requesting identity against the
//! broader collaborative resource the new knock relates to; if that already
//! returns `>= Some(Role::Member)`, the dispatcher treats the knock as
//! pre-approved and drives it through `decision::accept` with the same
//! policy used for manual acceptance. the "is this resource collaborative"
//! predicate is app-specific data haruspex does not own (same reasoning as
//! `Resource` ancestry, see `crate::acl::Resource`'s doc comment), so it
//! stays app-side.

mod admin;
mod authorization;
mod journal;
mod queries;
mod rules;
#[cfg(test)]
#[path = "conformance/tests.rs"]
mod conformance;
pub mod decision;
pub mod managed;
#[cfg(any(test, feature = "test-utils"))]
pub mod memory;
pub mod policy;
pub mod relay;
pub mod sqlite;
pub mod store;

pub use managed::{
    AcceptKnock, AcceptedKnock, KnockManagementError, KnockWithPeer, ManagedKnockStore,
    MAX_KNOCK_MESSAGE_CHARS,
};
pub use authorization::{
    group_grant_requires_strong, GrantPreview, GrantPreviewError, GroupGrantPreview,
    GroupResourceGrant, StrongAssertion, StrongAuthorizationError, StrongAuthorizer, StrongProof,
};
#[cfg(any(test, feature = "test-utils"))]
pub use authorization::{MemoryGrantPreview, MemoryStrongAuthorizer};
#[cfg(any(test, feature = "test-utils"))]
pub use memory::MemoryKnockStore;
pub use policy::{GrantOnAcceptPolicy, KnockOutcome, KnockPolicy, PolicyError};
pub use store::{KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus, KnockStore};
