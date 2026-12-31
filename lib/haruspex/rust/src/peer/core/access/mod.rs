//! authenticated friend knock handling, local app consent over host ports, direct app data and
//! direct admin exchanges.

mod admin;
mod app_data;
mod consent;
mod intent;
mod invites;
pub(super) mod joined_apps;
mod knocks;
mod membership;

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
pub(super) use membership::AppAccessStatus;

struct CloseStream<'a>(&'a dyn crate::peer::Stream);

impl Drop for CloseStream<'_> {
    fn drop(&mut self) {
        self.0.close();
    }
}
