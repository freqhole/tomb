//! the acl evaluator: `effective_role`, resource ancestry, the `RoleResolver`
//! seam, `Caller`, and the `on_access_changed` revocation hook.
//!
//! the model:
//!
//! ```text
//! resolve(node_id) -> Identity
//! subjects(identity) = { identity } union groups(identity) union { everyone }
//! effective_role(identity, resource) = max-privilege over RoleGrants
//!     matching (subjects x resource-and-its-ancestors)
//! ```
//!
//! `resolve(node_id) -> Identity` is `IdentityStore::resolve_device` (already
//! landed); this module is everything downstream of having an `identity_id`
//! in hand.
//!
//! # no caching, ever
//!
//! `AclEvaluator::effective_role` re-reads `GroupStore`/`GrantStore` on every
//! call - there is no cache to invalidate. this is deliberate and is what
//! makes the phase doc's revocation semantics true by construction: deleting
//! a `Membership` (`GroupStore::remove_member`) or a `RoleGrant`
//! (`GrantStore::revoke`) changes the result of the very next
//! `effective_role` call, full stop. what does NOT happen automatically is
//! tearing down an already-open connection/stream that was granted access
//! before the revocation - that is what `on_access_changed` (see
//! `access_change_bus`) is for.
//!
//! # missing grant means no access, by design
//!
//! this evaluator's default for "no matching grant, no resolver override" is
//! `None` (no access), never a fallback role. an app that wants "viewer by
//! default for docs already shared" implements that at the `RoleResolver`
//! level (see `resolver`), not by changing this evaluator's default.
//!
//! # blocked and removed come first
//!
//! a direct identity row that is `Role::Blocked` or has `removed_at` on the
//! exact resource means no access before any union. action scopes (see
//! `scopes`) follow from a live role only.

pub mod access_change_bus;
pub mod caller;
pub mod evaluator;
pub mod resolver;
pub mod scopes;
pub mod sqlite;
pub mod store;

pub use access_change_bus::{AccessChangeBus, AccessChangeSubject};
pub use caller::Caller;
pub use evaluator::AclEvaluator;
pub use resolver::RoleResolver;
pub use scopes::{effective_scopes, ActionScope, ActionScopes, EffectiveAccess, MAX_ACTION_SCOPES};
pub use store::{
    AdmissionClaim, AdmissionEntry, AdmissionHostKey, AdmissionReceipt, GrantStore, Resource,
    ResourceHost, ResourceKnockPolicy, ResourcePolicy, Role, RoleGrant, Subject,
};
