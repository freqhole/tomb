//! decisions for what we keep about a friend: alias, tags, the friend's own card and the
//! last-seen time. each checks write access to the friends dataset, then decides from the
//! snapshot without a claim.

use crate::identity::PeerKey;

use super::super::friend::decide::{
    decide_contact_card, decide_friend_label, decide_last_seen, ContactCardEvent,
    FriendLabelCommand,
};
use super::super::{
    Caller, Decision, EffectiveSocialPolicy, SocialError, SocialServiceImpl, SocialSnapshot,
    UnixMillis,
};

impl SocialServiceImpl {
    /// sets the local alias; `None` or a blank value clears it.
    pub fn set_alias(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        peer: &PeerKey,
        value: Option<&str>,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "set alias")?;
        let command = FriendLabelCommand::SetAlias(value.map(str::to_owned));
        decide_friend_label(snapshot, peer, &command, now)
    }

    pub fn add_tag(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        peer: &PeerKey,
        tag: &str,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "add tag")?;
        let command = FriendLabelCommand::AddTag(tag.to_owned());
        decide_friend_label(snapshot, peer, &command, now)
    }

    pub fn remove_tag(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        peer: &PeerKey,
        tag: &str,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "remove tag")?;
        let command = FriendLabelCommand::RemoveTag(tag.to_owned());
        decide_friend_label(snapshot, peer, &command, now)
    }

    /// stores a card from a friend; `event.authenticated` must come from the transport, not the message.
    pub fn store_contact_card(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        event: &ContactCardEvent,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "store contact card")?;
        decide_contact_card(snapshot, event, now)
    }

    /// records that a heartbeat from the friend was accepted now (stored at most once a minute).
    pub fn record_last_seen(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        peer: &PeerKey,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "record last seen")?;
        decide_last_seen(snapshot, peer, now)
    }
}
