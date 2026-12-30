//! authenticated friend knock handling, local app consent over host ports, and direct app data.

mod app_data;
mod consent;
mod invites;
pub(super) mod joined_apps;
mod knocks;

pub use consent::{
    AppExtensions, ConsentAccess, ConsentRequest, ConsentScopes, PeerConsent, ScopedError,
    ScopedPeer,
};
pub use invites::{InviteInput, InviteResult, PeerInvites};
pub use knocks::{KnockAnswer, KnockAnswerOptions, KnockError, KnockErrorCode, PeerAccess};

pub(super) use app_data::{
    addressed as app_data_addressed, decode as app_data_decode, AppDataState,
};
pub use app_data::{
    AppData, AppDataListener, AppSend, APP_DATA_MAX_BYTES, APP_DATA_PER_SENDER_PER_MINUTE,
    APP_DATA_SUBSCRIBERS_PER_APP,
};
pub(super) use consent::ConsentState;
