mod direct;
mod store;

#[cfg(feature = "world")]
pub(crate) use store::{
    seed_groups, SeedGroupMembership, SeedGroupMembershipStatus, SeedGroupRecord,
};

use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    friend::FriendStatus,
    identity::PeerKey,
    protocol::{GroupAnswer, GroupCard, GroupMessage, GroupNoticeKind},
    social::{
        LimitReached, OpaqueSocialRecord, SocialLimitName, SocialStore, SocialTransaction,
        UnixMillis,
    },
};

use super::{
    outbox::{OutboxDelivery, OutboxDraft, OutboxHandler, OutboxItem, OutboxStatus},
    profile::{avatar_reference, is_avatar_data, AvatarExchange},
    Context, PeerCore, PeerError,
};
use store::GroupRecords;
pub(crate) use store::{
    GroupSnapshotEntry, GroupSnapshotRow, Membership, MembershipStatus, OwnedGroup, PendingInvite,
};

pub(super) use store::put as put_record;
pub(super) use store::synced_value;

/// the live owned groups and joined memberships inside the caller's transaction; a corrupt row
/// is an error and a tombstone is skipped.
#[cfg(feature = "backup")]
pub(super) async fn live_groups(
    tx: &mut dyn SocialTransaction,
    now: UnixMillis,
) -> Result<(Vec<OwnedGroup>, Vec<Membership>), PeerError> {
    let records = store::read(tx, now).await?;
    Ok((
        records.owned.into_iter().map(|entry| entry.body).collect(),
        records
            .member_of
            .into_iter()
            .map(|entry| entry.body)
            .collect(),
    ))
}
pub use store::PeerGroupsSnapshot;

pub(super) const GROUP_OUTBOX: &str = "group-invite";
pub(super) struct GroupOutbox;
pub(super) const NOTICE_OUTBOX: &str = "group-notice";
pub(super) struct NoticeOutbox;
pub(super) const REPLY_OUTBOX: &str = "group-reply";
pub(super) struct ReplyOutbox;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, zod_gen_derive::ZodSchema)]
#[non_exhaustive]
pub enum GroupErrorCode {
    #[serde(rename = "already_invited")]
    AlreadyInvited,
    #[serde(rename = "already_member")]
    AlreadyMember,
    #[serde(rename = "failed")]
    Failed,
    #[serde(rename = "invalid_answer")]
    InvalidAnswer,
    #[serde(rename = "invalid_card")]
    InvalidCard,
    #[serde(rename = "limit_reached")]
    LimitReached,
    #[serde(rename = "not_a_friend")]
    NotAFriend,
    #[serde(rename = "not_active")]
    NotActive,
    #[serde(rename = "not_found")]
    NotFound,
    #[serde(rename = "unreachable")]
    Unreachable,
    #[serde(rename = "unsupported")]
    Unsupported,
}

impl GroupErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AlreadyInvited => "already_invited",
            Self::AlreadyMember => "already_member",
            Self::Failed => "failed",
            Self::InvalidAnswer => "invalid_answer",
            Self::InvalidCard => "invalid_card",
            Self::LimitReached => "limit_reached",
            Self::NotAFriend => "not_a_friend",
            Self::NotActive => "not_active",
            Self::NotFound => "not_found",
            Self::Unreachable => "unreachable",
            Self::Unsupported => "unsupported",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{detail}")]
#[non_exhaustive]
pub struct GroupError {
    pub code: GroupErrorCode,
    pub detail: String,
    /// which limit refused the command, when `code` is `LimitReached`.
    pub limit: Option<LimitReached>,
}

impl GroupError {
    fn new(code: GroupErrorCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
            limit: None,
        }
    }

    fn not_found() -> Self {
        Self::new(
            GroupErrorCode::NotFound,
            "no such group or pending invitation",
        )
    }

    fn failed(detail: impl Into<String>) -> Self {
        Self::new(GroupErrorCode::Failed, detail)
    }

    fn not_a_friend() -> Self {
        Self::new(
            GroupErrorCode::NotAFriend,
            "group invitations may only be sent to an active friend",
        )
    }

    fn unreachable() -> Self {
        Self::new(GroupErrorCode::Unreachable, "friend not reachable directly")
    }

    fn unsupported() -> Self {
        Self::new(
            GroupErrorCode::Unsupported,
            "friend does not negotiate groups v1",
        )
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupCreateOptions {
    pub description: Option<String>,
    pub accent: Option<i64>,
    /// the group picture as a data url; members fetch it from the owner.
    pub avatar: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupInviteResult {
    pub id: String,
    pub queued: bool,
}

impl PeerCore {
    pub async fn create_group(
        &self,
        name: &str,
        options: GroupCreateOptions,
    ) -> Result<String, GroupError> {
        let ctx = &self.inner;
        let _guard = ctx.group_lock.lock().await;
        active(ctx).await?;
        let picture = options.avatar.clone();
        let card = checked(GroupCard {
            created_at: Some(ctx.options.clock.now()),
            ..GroupCard::new(name.trim().to_owned(), options.description, options.accent)
        })?;
        picture.as_deref().map_or(Ok(()), checked_picture)?;
        let records = current(ctx).await.map_err(failed)?;
        group_limit(ctx, &records)?;
        let mut body = OwnedGroup {
            group_id: ctx.options.ids.next("group"),
            card,
            members: Vec::new(),
            pending: Vec::new(),
        };
        store::validate_owned(&body)?;
        put_with_picture(ctx, &mut body, picture.as_deref(), None).await?;
        Ok(body.group_id)
    }

    pub async fn rename_group(&self, group_id: &str, name: &str) -> Result<(), GroupError> {
        let ctx = &self.inner;
        let guard = ctx.group_lock.lock().await;
        active(ctx).await?;
        let records = current(ctx).await.map_err(failed)?;
        let group = records
            .owned
            .iter()
            .find(|entry| entry.body.group_id == group_id)
            .ok_or_else(GroupError::not_found)?;
        let next_card = checked(GroupCard {
            name: name.trim().to_owned(),
            ..group.body.card.clone()
        })?;
        if next_card.name == group.body.card.name {
            return Ok(());
        }
        let mut next = group.body.clone();
        next.card = next_card;
        put_owned(ctx, &next, Some(&group.row), false).await?;
        drop(guard);
        notify(ctx, group_id, &next.members).await
    }

    /// sets or clears (`None`) an owned group's picture and tells its members.
    pub async fn set_group_avatar(
        &self,
        group_id: &str,
        picture: Option<&str>,
    ) -> Result<(), GroupError> {
        let ctx = &self.inner;
        let guard = ctx.group_lock.lock().await;
        active(ctx).await?;
        let records = current(ctx).await.map_err(failed)?;
        let group = records
            .owned
            .iter()
            .find(|entry| entry.body.group_id == group_id)
            .ok_or_else(GroupError::not_found)?;
        picture.map_or(Ok(()), checked_picture)?;
        if picture.map(crate::peer::avatar::hash) == group.body.card.avatar {
            return Ok(());
        }
        let mut next = group.body.clone();
        next.card.avatar = None;
        put_with_picture(ctx, &mut next, picture, Some(&group.row)).await?;
        drop(guard);
        notify(ctx, group_id, &next.members).await
    }

    pub async fn invite_to_group(
        &self,
        group_id: &str,
        friend: PeerKey,
    ) -> Result<String, GroupError> {
        self.invite_to_group_with_delivery(group_id, friend)
            .await
            .map(|result| result.id)
    }

    pub async fn invite_to_group_with_delivery(
        &self,
        group_id: &str,
        friend: PeerKey,
    ) -> Result<GroupInviteResult, GroupError> {
        let ctx = &self.inner;
        ctx.outbox_start().await.map_err(failed)?;
        let _guard = ctx.group_lock.lock().await;
        active(ctx).await?;
        let records = current(ctx).await.map_err(failed)?;
        let group = records
            .owned
            .iter()
            .find(|entry| entry.body.group_id == group_id)
            .ok_or_else(GroupError::not_found)?;
        let body = &group.body;
        if body.members.contains(&friend) {
            return Err(GroupError::new(
                GroupErrorCode::AlreadyMember,
                "friend is already a member",
            ));
        }
        if body.pending.iter().any(|invite| invite.peer == friend) {
            return Err(GroupError::new(
                GroupErrorCode::AlreadyInvited,
                "friend already has an invitation",
            ));
        }
        direct::require_friend(ctx, &friend).await?;
        ctx.check_limit(SocialLimitName::PendingInvites, pending_count(&records))
            .and_then(|()| {
                ctx.check_limit(
                    SocialLimitName::GroupMembers,
                    body.members.len() + body.pending.len(),
                )
            })?;
        let id = ctx.options.ids.next("group-invite");
        let mut next = body.clone();
        next.pending.insert(
            0,
            PendingInvite {
                id: id.clone(),
                peer: friend.clone(),
            },
        );
        store::validate_owned(&next)?;
        let mut tx = ctx.options.store.begin().await.map_err(failed)?;
        let staged = async {
            let item = ctx
                .outbox_insert(
                    tx.as_mut(),
                    OutboxDraft {
                        id: id.clone(),
                        kind: GROUP_OUTBOX.into(),
                        target: friend,
                        payload_ref: group_id.into(),
                        expires_at: None,
                    },
                )
                .await?;
            store::put(
                tx.as_mut(),
                store::OWNED_KIND,
                group_id,
                &next,
                Some(&group.row),
                ctx.options.clock.now(),
                false,
            )
            .await?;
            Ok::<_, PeerError>(item)
        }
        .await;
        let item = match staged {
            Ok(item) => {
                tx.commit().await.map_err(failed)?;
                ctx.queue_capture();
                item
            }
            Err(error) => {
                tx.rollback().await;
                return Err(outbox_error(error));
            }
        };
        drop(_guard);
        let sent = ctx.outbox_committed(item).await.map_err(outbox_error)?;
        match sent.status {
            OutboxStatus::Delivered => Ok(GroupInviteResult { id, queued: false }),
            OutboxStatus::Waiting | OutboxStatus::Pending => {
                Ok(GroupInviteResult { id, queued: true })
            }
            _ => Err(match sent.last_error.as_deref() {
                Some("unsupported") => GroupError::unsupported(),
                Some("not_a_friend") => GroupError::not_a_friend(),
                Some(reason) => GroupError::failed(reason),
                None => GroupError::failed("group invite was not delivered"),
            }),
        }
    }
}

fn outbox_error(error: PeerError) -> GroupError {
    match error {
        PeerError::LimitReached(limit) => limit.into(),
        other => failed(other),
    }
}

#[async_trait]
impl OutboxHandler for GroupOutbox {
    async fn send(&self, ctx: &Context, item: &OutboxItem) -> OutboxDelivery {
        let group = match current(ctx).await {
            Ok(records) => records
                .owned
                .into_iter()
                .find(|entry| entry.body.group_id == item.payload_ref),
            Err(error) => return OutboxDelivery::Retry(error.to_string()),
        };
        let Some(group) = group.filter(|entry| {
            entry
                .body
                .pending
                .iter()
                .any(|invite| invite.id == item.id && invite.peer == item.target)
        }) else {
            return OutboxDelivery::Cancelled;
        };
        delivery(
            direct::send(
                ctx,
                &item.target,
                json!({
                    "type": "haruspex:group-invite", "v": 1, "group_id": item.payload_ref,
                    "invite_id": item.id, "card": group.body.card,
                }),
                None,
            )
            .await,
        )
    }

    async fn cancel(
        &self,
        ctx: &Context,
        tx: &mut dyn SocialTransaction,
        item: &OutboxItem,
    ) -> Result<(), PeerError> {
        let now = ctx.options.clock.now();
        if let Some(mut group) = store::read(tx, now)
            .await?
            .owned
            .into_iter()
            .find(|entry| entry.body.group_id == item.payload_ref)
        {
            let count = group.body.pending.len();
            group
                .body
                .pending
                .retain(|invite| invite.id != item.id || invite.peer != item.target);
            if group.body.pending.len() != count {
                store::put(
                    tx,
                    store::OWNED_KIND,
                    &item.payload_ref,
                    &group.body,
                    Some(&group.row),
                    now,
                    false,
                )
                .await?;
            }
        }
        Ok(())
    }
}

impl PeerCore {
    pub async fn remove_group_member(
        &self,
        group_id: &str,
        friend: PeerKey,
    ) -> Result<(), GroupError> {
        let ctx = &self.inner;
        let guard = ctx.group_lock.lock().await;
        active(ctx).await?;
        let records = current(ctx).await.map_err(failed)?;
        let group = records
            .owned
            .iter()
            .find(|entry| entry.body.group_id == group_id)
            .ok_or_else(GroupError::not_found)?;
        if !group.body.members.contains(&friend) {
            return Err(GroupError::new(
                GroupErrorCode::NotFound,
                "friend is not a member",
            ));
        }
        let mut next = group.body.clone();
        next.members.retain(|member| member != &friend);
        put_owned(ctx, &next, Some(&group.row), false).await?;
        drop(guard);
        notify(ctx, group_id, &[friend]).await
    }

    pub async fn delete_group(&self, group_id: &str) -> Result<(), GroupError> {
        let ctx = &self.inner;
        let guard = ctx.group_lock.lock().await;
        active(ctx).await?;
        let records = current(ctx).await.map_err(failed)?;
        let group = records
            .owned
            .iter()
            .find(|entry| entry.body.group_id == group_id)
            .ok_or_else(GroupError::not_found)?;
        put_owned(ctx, &group.body, Some(&group.row), true).await?;
        drop(guard);
        notify(ctx, group_id, &group.body.members).await
    }

    pub async fn respond_to_group_invite(
        &self,
        invite_id: &str,
        answer: GroupAnswer,
    ) -> Result<(), GroupError> {
        let ctx = &self.inner;
        let guard = ctx.group_lock.lock().await;
        active(ctx).await?;
        let answer = match answer {
            GroupAnswer::Accept => MembershipStatus::Member,
            GroupAnswer::Decline => MembershipStatus::Pending,
            GroupAnswer::Leave => {
                return Err(GroupError::new(
                    GroupErrorCode::InvalidAnswer,
                    "expected accept or decline",
                ))
            }
        };
        let records = current(ctx).await.map_err(failed)?;
        let mut found = records
            .invites
            .iter()
            .filter(|entry| entry.body.invite_id == invite_id);
        let entry = found.next().ok_or_else(GroupError::not_found)?;
        if found.next().is_some() {
            return Err(GroupError::failed("duplicate pending invitation id"));
        }
        if answer == MembershipStatus::Member {
            group_limit(ctx, &records)?;
        }
        let mut next = entry.body.clone();
        next.status = answer;
        let deleted = answer == MembershipStatus::Pending;
        reply(ctx, guard, &next, &entry.row, deleted).await
    }

    pub async fn leave_group(&self, group_id: &str) -> Result<(), GroupError> {
        let ctx = &self.inner;
        let guard = ctx.group_lock.lock().await;
        active(ctx).await?;
        let records = current(ctx).await.map_err(failed)?;
        let mut found = records
            .member_of
            .iter()
            .filter(|entry| entry.body.group_id == group_id);
        let entry = found.next().ok_or_else(GroupError::not_found)?;
        if found.next().is_some() {
            return Err(GroupError::failed("duplicate group membership"));
        }
        reply(ctx, guard, &entry.body, &entry.row, true).await
    }
}

pub(super) async fn receive(
    ctx: &Context,
    from: &PeerKey,
    device: &PeerKey,
    message: &GroupMessage,
) -> Result<bool, PeerError> {
    let _guard = ctx.group_lock.lock().await;
    let snapshot = ctx.read(ctx.scope([from])).await?;
    let active_friend = snapshot.edges.iter().any(|edge| {
        edge.deleted_at.is_none()
            && edge.peer_key.as_ref() == Some(from)
            && matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
    });
    if !active_friend || direct::verified_body(device, ctx.key(), message).is_none() {
        return Ok(false);
    }
    let mut tx = ctx.options.store.begin().await?;
    let at = ctx.options.clock.now();
    let records = store::read(tx.as_mut(), at).await?;
    let mut after = None;
    let mut notice_entry = None;
    let changed = match message {
        GroupMessage::Invite(frame) => {
            if frame.expires_at.is_some_and(|expires| expires <= at)
                || records.all_memberships.iter().any(|entry| {
                    entry.body.owner == *from && entry.body.invite_id == frame.invite_id
                })
                || records
                    .invites
                    .iter()
                    .chain(records.member_of.iter())
                    .any(|entry| entry.body.owner == *from && entry.body.group_id == frame.group_id)
            {
                false
            } else if let Err(limited) =
                ctx.check_limit(SocialLimitName::ReceivedInvites, records.invites.len())
            {
                // an invitation is not a command: past the limit it is dropped and counted.
                ctx.finding("group_limit_reached", limited);
                false
            } else {
                let body = Membership {
                    group_id: frame.group_id.clone(),
                    invite_id: frame.invite_id.clone(),
                    owner: from.clone(),
                    card: frame.card.clone(),
                    status: MembershipStatus::Pending,
                    expires_at: frame.expires_at,
                    device: Some(device.clone()),
                };
                store::validate_membership(&body)
                    .map_err(|_| PeerError::Invalid("invalid group membership record"))?;
                let id = store::membership_id(from, &frame.invite_id);
                store::put(
                    tx.as_mut(),
                    store::MEMBERSHIP_KIND,
                    &id,
                    &body,
                    None,
                    at,
                    false,
                )
                .await?;
                true
            }
        }
        GroupMessage::Reply(frame) => {
            let Some(group) = records
                .owned
                .iter()
                .find(|entry| entry.body.group_id == frame.group_id)
            else {
                tx.rollback().await;
                return Ok(false);
            };
            let mut next = group.body.clone();
            match frame.answer {
                GroupAnswer::Leave if next.members.contains(from) => {
                    next.members.retain(|member| member != from);
                }
                GroupAnswer::Accept | GroupAnswer::Decline => {
                    let Some(position) = next.pending.iter().position(|invite| {
                        Some(invite.id.as_str()) == frame.invite_id.as_deref()
                            && &invite.peer == from
                    }) else {
                        tx.rollback().await;
                        return Ok(false);
                    };
                    next.pending.remove(position);
                    if frame.answer == GroupAnswer::Accept {
                        next.members.insert(0, from.clone());
                    }
                }
                _ => {
                    tx.rollback().await;
                    return Ok(false);
                }
            }
            store::validate_owned(&next)
                .map_err(|_| PeerError::Invalid("invalid owned group record"))?;
            store::put(
                tx.as_mut(),
                store::OWNED_KIND,
                &next.group_id,
                &next,
                Some(&group.row),
                at,
                false,
            )
            .await?;
            // the owner announces itself to a new member so it can fetch the group picture.
            if frame.answer == GroupAnswer::Accept && next.card.avatar.is_some() {
                after = Some(After::Offer);
            }
            true
        }
        GroupMessage::Notice(frame) => {
            let Some(entry) = records
                .member_of
                .iter()
                .find(|entry| entry.body.owner == *from && entry.body.group_id == frame.group_id)
            else {
                tx.rollback().await;
                return Ok(false);
            };
            let mut next = entry.body.clone();
            let deleted = match &frame.notice {
                GroupNoticeKind::Updated { card } => {
                    // created_at is set once: an update that changes it is dropped.
                    let created_at = entry.body.card.created_at;
                    if card.created_at.is_some() && card.created_at != created_at {
                        tx.rollback().await;
                        return Ok(false);
                    }
                    next.card = GroupCard {
                        created_at: created_at.or(card.created_at),
                        ..card.clone()
                    };
                    if next.card.avatar.is_some() {
                        after = Some(After::Fetch);
                    }
                    false
                }
                GroupNoticeKind::Removed {} | GroupNoticeKind::Deleted {} => true,
            };
            if !deleted && next.card == entry.body.card {
                tx.rollback().await;
                return Ok(false);
            }
            store::put(
                tx.as_mut(),
                store::MEMBERSHIP_KIND,
                entry.row.id.as_str(),
                &next,
                Some(&entry.row),
                at,
                deleted,
            )
            .await?;
            let mut row = super::notifications::entry(
                "system",
                &format!("group:{}:{}", entry.row.id.as_str(), entry.row.revision + 1),
                at.get(),
                Some(super::notifications::person(from, None)),
                "inbox-notification-system",
            );
            row.target.id = frame.group_id.clone();
            notice_entry = Some(row);
            true
        }
    };
    if changed {
        tx.commit().await?;
        ctx.queue_capture();
        if let Some(row) = notice_entry {
            ctx.add_inbox_entry(row);
        }
        match after {
            Some(After::Offer) => ctx.start_avatar_exchange(from, AvatarExchange::Publish),
            Some(After::Fetch) => ctx.start_group_pictures(from),
            None => {}
        }
    } else {
        tx.rollback().await;
    }
    Ok(changed)
}

/// what to start once a received change is committed.
enum After {
    /// the owner greets a new member, whose hello handling then fetches the picture.
    Offer,
    /// a member fetches an updated group picture from the owner.
    Fetch,
}

pub(super) async fn owned_members(
    ctx: &Context,
    group: &str,
) -> Result<Option<Vec<PeerKey>>, PeerError> {
    let mut tx = ctx.options.store.begin().await?;
    let records = store::read(tx.as_mut(), ctx.options.clock.now()).await;
    tx.rollback().await;
    Ok(records?
        .owned
        .into_iter()
        .find(|entry| entry.body.group_id == group)
        .map(|entry| entry.body.members))
}

pub(super) async fn snapshot(
    store: &dyn SocialStore,
    now: UnixMillis,
) -> Result<PeerGroupsSnapshot, PeerError> {
    let mut tx = store.begin().await?;
    let records = store::read(tx.as_mut(), now).await;
    tx.rollback().await;
    Ok(records?.snapshot())
}

fn checked(card: GroupCard) -> Result<GroupCard, GroupError> {
    if card.within_bounds() {
        Ok(card)
    } else {
        Err(GroupError::new(
            GroupErrorCode::InvalidCard,
            "group card is outside its bounds",
        ))
    }
}

fn checked_picture(picture: &str) -> Result<(), GroupError> {
    if is_avatar_data(picture) {
        Ok(())
    } else {
        Err(GroupError::new(
            GroupErrorCode::InvalidCard,
            "the group picture is not a valid image",
        ))
    }
}

/// stores the picture (if any) before the record naming it, under the state lock so no sweep runs between.
async fn put_with_picture(
    ctx: &Context,
    body: &mut OwnedGroup,
    picture: Option<&str>,
    previous: Option<&OpaqueSocialRecord>,
) -> Result<(), GroupError> {
    let mut state = ctx.state.lock().await;
    if let Some(picture) = picture {
        body.card.avatar = Some(ctx.put_avatar(picture).await.map_err(failed)?);
    }
    put_owned(ctx, body, previous, false).await?;
    ctx.sweep_avatars(&mut state).await.map_err(failed)
}

/// the picture hashes of owned and joined groups, or only of the groups `owner` owns.
pub(super) async fn pictures(
    ctx: &Context,
    owner: Option<&PeerKey>,
) -> Result<Vec<String>, PeerError> {
    let records = current(ctx).await?;
    let joined = records
        .member_of
        .iter()
        .filter(|entry| owner.is_none_or(|owner| &entry.body.owner == owner))
        .map(|entry| &entry.body.card);
    let owned = records
        .owned
        .iter()
        .filter(|_| owner.is_none())
        .map(|entry| &entry.body.card);
    let mut out: Vec<String> = owned
        .chain(joined)
        .filter_map(|card| avatar_reference(card.avatar.as_deref()))
        .collect();
    out.sort_unstable();
    out.dedup();
    Ok(out)
}

/// whether `peer` is a current member of an owned group whose picture is `hash`.
pub(super) async fn serves_picture(
    ctx: &Context,
    peer: &PeerKey,
    hash: &str,
) -> Result<bool, PeerError> {
    Ok(current(ctx).await?.owned.iter().any(|entry| {
        avatar_reference(entry.body.card.avatar.as_deref()).as_deref() == Some(hash)
            && entry.body.members.contains(peer)
    }))
}

impl From<LimitReached> for GroupError {
    fn from(limited: LimitReached) -> Self {
        Self {
            code: GroupErrorCode::LimitReached,
            detail: limited.to_string(),
            limit: Some(limited),
        }
    }
}

fn group_limit(ctx: &Context, records: &GroupRecords) -> Result<(), LimitReached> {
    ctx.check_limit(
        SocialLimitName::Groups,
        records.owned.len() + records.member_of.len(),
    )
}

fn pending_count(records: &GroupRecords) -> usize {
    records
        .owned
        .iter()
        .map(|entry| entry.body.pending.len())
        .sum::<usize>()
}

async fn current(ctx: &Context) -> Result<GroupRecords, PeerError> {
    let mut tx = ctx.options.store.begin().await?;
    let records = store::read(tx.as_mut(), ctx.options.clock.now()).await;
    tx.rollback().await;
    records
}

pub(super) async fn inbox_invites(
    ctx: &Context,
) -> Result<Vec<crate::inbox::read_model::InboxEntry>, PeerError> {
    use super::notifications::{entry, invite_actions, person, resolve};
    use crate::inbox::read_model::InboxEntryState::Resolved;

    let now = ctx.options.clock.now();
    Ok(current(ctx)
        .await?
        .all_memberships
        .into_iter()
        .map(|item| {
            let mut row = entry(
                "group-invite",
                item.row.id.as_str(),
                item.row.updated_at,
                Some(person(&item.body.owner, None)),
                "inbox-summary-group",
            );
            row.target.id = item.body.invite_id;
            let how = if item.body.status == MembershipStatus::Member {
                Some("accepted")
            } else if item.row.deleted_at.is_some() {
                Some("declined")
            } else if item.body.expires_at.is_some_and(|at| at <= now) {
                Some("expired")
            } else {
                None
            };
            if let Some(how) = how {
                resolve(&mut row, Resolved, how, item.row.updated_at);
            } else {
                row.actions = invite_actions();
            }
            row
        })
        .collect())
}

async fn active(ctx: &Context) -> Result<(), GroupError> {
    ctx.ensure_hydrated().await.map_err(failed)?;
    let signer = ctx.options.signer.key();
    let own = ctx.device_set(ctx.key()).await.map_err(failed)?;
    let is_active = own.as_ref().map_or_else(
        || signer == ctx.key(),
        |set| {
            set.devices.iter().any(|entry| {
                &entry.key == signer && entry.status == crate::devices::DeviceStatus::Active
            })
        },
    );
    if is_active {
        Ok(())
    } else {
        Err(GroupError::new(
            GroupErrorCode::NotActive,
            "the sending device is not active",
        ))
    }
}

async fn put_owned(
    ctx: &Context,
    body: &OwnedGroup,
    previous: Option<&OpaqueSocialRecord>,
    deleted: bool,
) -> Result<(), GroupError> {
    store::validate_owned(body)?;
    let mut tx = ctx.options.store.begin().await.map_err(failed)?;
    if let Err(error) = store::put(
        tx.as_mut(),
        store::OWNED_KIND,
        &body.group_id,
        body,
        previous,
        ctx.options.clock.now(),
        deleted,
    )
    .await
    {
        tx.rollback().await;
        return Err(failed(error));
    }
    tx.commit().await.map_err(failed)?;
    ctx.changed();
    ctx.queue_capture();
    Ok(())
}

async fn put_membership(
    ctx: &Context,
    body: &Membership,
    previous: Option<&OpaqueSocialRecord>,
    deleted: bool,
) -> Result<(), GroupError> {
    store::validate_membership(body)?;
    let id = store::membership_id(&body.owner, &body.invite_id);
    let mut tx = ctx.options.store.begin().await.map_err(failed)?;
    if let Err(error) = store::put(
        tx.as_mut(),
        store::MEMBERSHIP_KIND,
        &id,
        body,
        previous,
        ctx.options.clock.now(),
        deleted,
    )
    .await
    {
        tx.rollback().await;
        return Err(failed(error));
    }
    tx.commit().await.map_err(failed)?;
    ctx.changed();
    ctx.queue_capture();
    Ok(())
}

/// queues a notice for each member; the notice says what the group is when it goes out, so a
/// member who already has one waiting gets nothing new. unreachable when a member missed the
/// first attempt; the outbox keeps retrying.
async fn notify(ctx: &Arc<Context>, group_id: &str, peers: &[PeerKey]) -> Result<(), GroupError> {
    let waiting = ctx.outbox_active(NOTICE_OUTBOX).await.map_err(failed)?;
    let mut missed = 0;
    for peer in peers {
        if waiting.iter().any(|item| {
            item.status == OutboxStatus::Waiting
                && item.target == *peer
                && item.payload_ref == group_id
        }) {
            missed += 1;
            continue;
        }
        let draft = OutboxDraft {
            id: ctx.options.ids.next(NOTICE_OUTBOX),
            kind: NOTICE_OUTBOX.into(),
            target: peer.clone(),
            payload_ref: group_id.into(),
            expires_at: None,
        };
        let delivered = enqueue(ctx, draft, None, ())
            .await
            .is_ok_and(|item| item.status == OutboxStatus::Delivered);
        if !delivered {
            missed += 1;
        }
    }
    if missed == 0 {
        Ok(())
    } else {
        Err(GroupError::new(
            GroupErrorCode::Unreachable,
            format!("group changed locally; notice did not reach {missed} member(s)"),
        ))
    }
}

/// a membership write staged with a queued item: the body, the row it replaces, and whether it is
/// a tombstone.
type Staged<'a> = (&'a Membership, &'a OpaqueSocialRecord, bool);

/// inserts the item (and the staged write) in one transaction, releases `held` (the group lock),
/// then makes the first attempt.
async fn enqueue(
    ctx: &Arc<Context>,
    draft: OutboxDraft,
    stage: Option<Staged<'_>>,
    held: impl Send,
) -> Result<OutboxItem, PeerError> {
    ctx.outbox_start().await?;
    let mut tx = ctx.options.store.begin().await?;
    let staged = async {
        let item = ctx.outbox_insert(tx.as_mut(), draft).await?;
        if let Some((body, previous, deleted)) = stage {
            stage_membership(ctx, tx.as_mut(), body, previous, deleted).await?;
        }
        Ok::<_, PeerError>(item)
    }
    .await;
    let item = match staged {
        Ok(item) => {
            tx.commit().await?;
            item
        }
        Err(error) => {
            tx.rollback().await;
            return Err(error);
        }
    };
    if stage.is_some() {
        ctx.changed();
        ctx.queue_capture();
    }
    drop(held);
    ctx.outbox_committed(item).await
}

async fn stage_membership(
    ctx: &Context,
    tx: &mut dyn SocialTransaction,
    body: &Membership,
    previous: &OpaqueSocialRecord,
    deleted: bool,
) -> Result<(), PeerError> {
    store::validate_membership(body)
        .map_err(|_| PeerError::Invalid("invalid group membership record"))?;
    let id = store::membership_id(&body.owner, &body.invite_id);
    store::put(
        tx,
        store::MEMBERSHIP_KIND,
        &id,
        body,
        Some(previous),
        ctx.options.clock.now(),
        deleted,
    )
    .await
}

/// answers the owner through the outbox; the reply says what the membership is when it goes out.
/// leaving while the accept still waits never reached the owner, so it becomes a decline.
async fn reply(
    ctx: &Arc<Context>,
    held: impl Send,
    body: &Membership,
    previous: &OpaqueSocialRecord,
    deleted: bool,
) -> Result<(), GroupError> {
    direct::require_friend(ctx, &body.owner).await?;
    let id = store::membership_id(&body.owner, &body.invite_id);
    let waiting = ctx.outbox_active(REPLY_OUTBOX).await.map_err(failed)?;
    if waiting.iter().any(|item| {
        item.status == OutboxStatus::Waiting && item.target == body.owner && item.payload_ref == id
    }) {
        let mut next = body.clone();
        if deleted {
            next.status = MembershipStatus::Pending;
        }
        return put_membership(ctx, &next, Some(previous), deleted).await;
    }
    let draft = OutboxDraft {
        id: ctx.options.ids.next(REPLY_OUTBOX),
        kind: REPLY_OUTBOX.into(),
        target: body.owner.clone(),
        payload_ref: id,
        expires_at: None,
    };
    let sent = enqueue(ctx, draft, Some((body, previous, deleted)), held)
        .await
        .map_err(outbox_error)?;
    if sent.status != OutboxStatus::Failed {
        return Ok(());
    }
    Err(match sent.last_error.as_deref() {
        Some("unsupported") => GroupError::unsupported(),
        Some("not_a_friend") => GroupError::not_a_friend(),
        Some(reason) => GroupError::failed(reason),
        None => GroupError::failed("group answer was not delivered"),
    })
}

fn delivery(result: Result<(), GroupError>) -> OutboxDelivery {
    match result {
        Ok(()) => OutboxDelivery::Accepted,
        Err(error) if error.code == GroupErrorCode::Unreachable => {
            OutboxDelivery::Retry("unreachable".into())
        }
        Err(error) => OutboxDelivery::Fail(error.code.as_str().into()),
    }
}

#[async_trait]
impl OutboxHandler for NoticeOutbox {
    async fn send(&self, ctx: &Context, item: &OutboxItem) -> OutboxDelivery {
        // the group as it stands now: retries and repeated changes collapse into one notice.
        let group = async {
            let mut tx = ctx.options.store.begin().await?;
            let group = store::owned_any(tx.as_mut(), &item.payload_ref).await;
            tx.rollback().await;
            group
        }
        .await;
        let notice = match group {
            Err(error) => return OutboxDelivery::Retry(error.to_string()),
            Ok(Some(group)) if group.row.deleted_at.is_none() => {
                if group.body.members.contains(&item.target) {
                    GroupNoticeKind::Updated {
                        card: group.body.card,
                    }
                } else {
                    GroupNoticeKind::Removed {}
                }
            }
            Ok(_) => GroupNoticeKind::Deleted {},
        };
        let frame = json!({
            "type": "haruspex:group-notice", "v": 1, "group_id": item.payload_ref, "notice": notice,
        });
        match direct::send(ctx, &item.target, frame, None).await {
            // a member who is no longer a friend or cannot take groups has nothing left to hear.
            Err(error) if error.code != GroupErrorCode::Unreachable => OutboxDelivery::Cancelled,
            result => delivery(result),
        }
    }
}

#[async_trait]
impl OutboxHandler for ReplyOutbox {
    async fn send(&self, ctx: &Context, item: &OutboxItem) -> OutboxDelivery {
        let found = match current(ctx).await {
            Ok(records) => records.all_memberships.into_iter().find(|entry| {
                entry.row.id.as_str() == item.payload_ref && entry.body.owner == item.target
            }),
            Err(error) => return OutboxDelivery::Retry(error.to_string()),
        };
        let Some(store::Entry { row, body }) = found else {
            return OutboxDelivery::Cancelled;
        };
        let gone = row.deleted_at.is_some();
        let frame = match (body.status, gone) {
            (MembershipStatus::Member, true) => json!({
                "type": "haruspex:group-reply", "v": 1, "group_id": body.group_id, "answer": "leave",
            }),
            (MembershipStatus::Member, false) | (MembershipStatus::Pending, true) => json!({
                "type": "haruspex:group-reply", "v": 1, "group_id": body.group_id,
                "invite_id": body.invite_id,
                "answer": if gone { "decline" } else { "accept" },
            }),
            (MembershipStatus::Pending, false) => return OutboxDelivery::Cancelled,
        };
        delivery(direct::send(ctx, &body.owner, frame, body.device.as_ref()).await)
    }
}

fn failed(error: impl std::fmt::Display) -> GroupError {
    GroupError::failed(error.to_string())
}
