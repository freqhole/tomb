//! authenticated friend knock handling and local app consent over host ports.

mod consent;
mod knocks;

pub use consent::{
    AppExtensions, ConsentAccess, ConsentRequest, ConsentScopes, PeerConsent, ScopedError,
    ScopedPeer,
};
pub use knocks::{KnockAnswer, KnockAnswerOptions, KnockError, KnockErrorCode, PeerAccess};

pub(super) use consent::ConsentState;
