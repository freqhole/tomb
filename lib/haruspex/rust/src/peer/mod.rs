//! the peer core and its runtime ports, independent of transport adapters and hosts.
//! remove this module with its peer consumers; the protocol and stores do not need it.

pub mod avatar;
pub mod bootstrap;
mod bridge;
mod clock;
mod core;
mod ids;
#[cfg(feature = "iroh")]
mod iroh_key_map;
#[cfg(feature = "iroh")]
mod iroh_transport;
mod ports;

pub use crate::social::Reachability;
#[cfg(any(test, feature = "test-utils"))]
pub(crate) use bridge::handle as bridge_handle;
pub use bridge::{changed_event, BridgeError, PeerBridge};
pub use clock::SystemClock;
#[cfg(any(test, feature = "test-utils"))]
pub(crate) use core::proof::sign_for as sign_fixture_message_for;
#[cfg(any(test, feature = "test-utils"))]
pub(crate) use core::proof::sign_outbound as sign_fixture_message;
pub use core::{
    AvatarView, ChangeHook, DeviceChangeRefusal, DeviceLinkApproval, DeviceLinkError,
    DevicePlatform, GroupCreateOptions, GroupError, GroupErrorCode, LinkBundleImport, LinkHost,
    LinkHostError, LinkHostOptions, LinkHostResult, LinkOfferOptions, NewDeviceLink, PeerCore,
    PeerDeviceLink, PeerDeviceOptions, PeerError, PeerFinding, PeerGroupsSnapshot, PeerLimits,
    PeerOptions, PeerProfile, PeerRelayOptions, PeerSettings, PeerSigner, PeerSnapshot,
    PeerSyncOptions, ProfilePatch, ProfileUpdateError, RequestsAnswer, SettingLock, SettingLocks,
    SettingName, SettingsPatch, VersionNotice, PEER_CORE_APP,
};
pub use ids::RandomIds;
#[cfg(feature = "iroh")]
pub use iroh_transport::{
    load_or_create_key, open_iroh_peer, open_iroh_transport, IrohAddressBook, IrohPeer,
    IrohTransport, IrohTransportRuntime,
};
pub use ports::{
    Cancel, Clock, DialError, DialErrorKind, IdSource, Stream, StreamHandler, Transport,
};
