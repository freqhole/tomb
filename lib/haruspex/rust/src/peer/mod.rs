//! the peer core and its runtime ports, independent of transport adapters and hosts.
//! remove this module with its peer consumers; the protocol and stores do not need it.

mod core;
mod ports;

pub use crate::social::Reachability;
pub use core::{
    PeerCore, PeerError, PeerFinding, PeerOptions, PeerRelayOptions, PeerSigner, PeerSnapshot,
    PEER_CORE_APP,
};
pub use ports::{
    Cancel, Clock, DialError, DialErrorKind, IdSource, Stream, StreamHandler, Transport,
};
