//! the peer core and its runtime ports, independent of transport adapters and hosts.
//! remove this module with its peer consumers; the protocol and stores do not need it.

mod clock;
mod core;
mod ids;
#[cfg(feature = "iroh")]
mod iroh_key_map;
#[cfg(feature = "iroh")]
mod iroh_transport;
mod ports;

pub use crate::social::Reachability;
pub use clock::SystemClock;
pub use core::{
    PeerCore, PeerError, PeerFinding, PeerOptions, PeerRelayOptions, PeerSigner, PeerSnapshot,
    PEER_CORE_APP,
};
pub use ids::RandomIds;
#[cfg(feature = "iroh")]
pub use iroh_transport::{IrohAddressBook, IrohTransport};
pub use ports::{
    Cancel, Clock, DialError, DialErrorKind, IdSource, Stream, StreamHandler, Transport,
};
