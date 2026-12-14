//! the store traits behind which every app-facing haruspex api sits:
//! `IdentityStore`, `PeerDirectory`, `FriendStore`, `KnockStore`,
//! `GrantStore`, `CredentialStore`, `GroupStore`, `ChallengeStore`,
//! `InviteStore`. see PHASE_4_HARUSPEX_RUST.md's module map for the design
//! these are lifted from, and `docs/automerge-spike.md` for the design spike
//! that established the trait shapes.

pub mod challenge_store;
pub mod credential_store;
pub mod friend_store;
pub mod grant_store;
pub mod group_store;
pub mod identity_store;
pub mod invite_store;
pub mod knock_store;
pub mod peer_directory;

pub use challenge_store::{Challenge, ChallengeKind, ChallengeStore, SaveChallengeArgs};
pub use credential_store::{Credential, CredentialManagementStore, CredentialStore};
pub use friend_store::{FriendDirection, FriendEdge, FriendStatus, FriendStore};
pub use grant_store::{GrantStore, Resource, Role, RoleGrant, Subject};
pub use group_store::{Group, GroupManagementError, GroupStore, ManagedGroupStore, Membership};
pub use identity_store::{
    ApiKeyEnsureStore, DeviceManagementStore, IdentityCompareAndSetStore, IdentityStore,
    IdentityUniqueMetadataStore,
};
pub use invite_store::{
    generate_invite_code, InviteCode, InviteCodeType, InviteManagementStore, InviteStore,
};
pub use knock_store::{
    KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus, KnockStore,
};
pub use peer_directory::PeerDirectory;
