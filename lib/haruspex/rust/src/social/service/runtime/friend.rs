//! the runtime entry points for what we keep about a friend: alias, tags, the friend's own card
//! and the last-seen time. each is one authorized transaction over a claimless decision.

use super::{SocialRuntime, LOCAL_KINDS};
use crate::identity::PeerKey;
use crate::social::{ContactCardEvent, Decision, SocialError, SocialScope, UnixMillis};

impl SocialRuntime<'_> {
    /// sets the local alias; `None` or a blank value clears it.
    pub async fn set_alias(
        &self,
        peer: &PeerKey,
        value: Option<&str>,
        scope: &SocialScope,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        Self::require_scope(scope, peer, &LOCAL_KINDS)?;
        self.apply_local(scope, now, |snapshot, policy| {
            self.decisions
                .set_alias(&self.caller, snapshot, peer, value, policy, now)
        })
        .await
    }

    pub async fn add_tag(
        &self,
        peer: &PeerKey,
        tag: &str,
        scope: &SocialScope,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        Self::require_scope(scope, peer, &LOCAL_KINDS)?;
        self.apply_local(scope, now, |snapshot, policy| {
            self.decisions
                .add_tag(&self.caller, snapshot, peer, tag, policy, now)
        })
        .await
    }

    pub async fn remove_tag(
        &self,
        peer: &PeerKey,
        tag: &str,
        scope: &SocialScope,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        Self::require_scope(scope, peer, &LOCAL_KINDS)?;
        self.apply_local(scope, now, |snapshot, policy| {
            self.decisions
                .remove_tag(&self.caller, snapshot, peer, tag, policy, now)
        })
        .await
    }

    /// stores a card from a friend; `event.authenticated` must come from the transport, not the message.
    pub async fn store_contact_card(
        &self,
        event: &ContactCardEvent,
        scope: &SocialScope,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        Self::require_scope(scope, &event.peer, &LOCAL_KINDS)?;
        self.apply_local(scope, now, |snapshot, policy| {
            self.decisions
                .store_contact_card(&self.caller, snapshot, event, policy, now)
        })
        .await
    }

    /// records that a heartbeat from the friend was accepted now (stored at most once a minute).
    pub async fn record_last_seen(
        &self,
        peer: &PeerKey,
        scope: &SocialScope,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        Self::require_scope(scope, peer, &LOCAL_KINDS)?;
        self.apply_local(scope, now, |snapshot, policy| {
            self.decisions
                .record_last_seen(&self.caller, snapshot, peer, policy, now)
        })
        .await
    }

    /// restores a local friend edge only after the peer confirmed it over an authenticated query.
    pub async fn restore_confirmed_friend(
        &self,
        peer: &PeerKey,
        id: crate::social::RecordId,
        scope: &SocialScope,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        Self::require_scope(scope, peer, &LOCAL_KINDS)?;
        self.apply_local(scope, now, |snapshot, _policy| {
            self.decisions
                .restore_confirmed_friend(snapshot, peer, now, id)
        })
        .await
    }
}
