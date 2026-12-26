use std::{collections::HashSet, convert::Infallible};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    identity::PeerKey,
    inbox::{
        read_model::*, receive_delivery, InboxAction, InboxError, InboxItemBody, InboxItemDelivery,
        InboxStoreError, InboxSummary, InsertResult, OpenLink, OwnKeyStore, SharePolicy,
        ShareRecipient,
    },
    record::RecordBody,
    social::{LimitReached, OrderedCursor, RecordId, SocialLimitName, UnixMillis},
};

use super::{groups, limits, Context, PeerCore, PeerError};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareDraft {
    pub recipients: Vec<ShareRecipient>,
    pub app_id: String,
    pub summary: InboxSummary,
    pub payload_ref: OpenLink,
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ShareFilter {
    pub app: Option<String>,
    pub unread: Option<bool>,
    pub dismissed: Option<bool>,
    pub limit: Option<usize>,
    pub after: Option<OrderedCursor>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShareCounts {
    pub total: usize,
    pub unread: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum ShareFailure {
    #[error("share has expired or has an invalid expiry")]
    Expired,
    #[error("could not prepare or receive share")]
    Failed,
    #[error("no local member roster for this group")]
    GroupUnavailable,
    #[error("invalid share envelope, draft, or recipient")]
    InvalidShare,
    #[error(transparent)]
    LimitReached(#[from] LimitReached),
    #[error("shares require active friends")]
    NotAFriend,
    #[error(
        "direct share delivery is not negotiated; relay-held shares require a sealed relay path"
    )]
    Unreachable,
}

impl ShareFailure {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Expired => "expired",
            Self::Failed => "failed",
            Self::GroupUnavailable => "group_unavailable",
            Self::InvalidShare => "invalid_share",
            Self::LimitReached(_) => "limit_reached",
            Self::NotAFriend => "not_a_friend",
            Self::Unreachable => "unreachable",
        }
    }
}

pub struct PeerShares<'a>(&'a PeerCore);

impl PeerCore {
    pub fn shares(&self) -> PeerShares<'_> {
        PeerShares(self)
    }
}

impl PeerShares<'_> {
    /// validate locally without dialing, enqueueing, or reporting delivery.
    pub async fn send(&self, draft: ShareDraft) -> Result<Infallible, ShareFailure> {
        let ctx = &self.0.inner;
        if draft.recipients.is_empty() || !has_url(&draft.payload_ref) {
            return Err(ShareFailure::InvalidShare);
        }
        let now = ctx.options.clock.now();
        let policy = SharePolicy::default();
        let default_deadline = now.get() + i64::from(policy.default_expiry_days()) * 86_400_000;
        let deadline = draft.expires_at.unwrap_or(default_deadline);
        let expires_at = deadline.min(default_deadline);
        if UnixMillis::new(deadline).is_err()
            || UnixMillis::new(expires_at).is_err()
            || expires_at <= now.get()
        {
            return Err(ShareFailure::Expired);
        }
        InboxItemBody::from_delivery(&InboxItemDelivery {
            source_item_id: String::new(),
            kind: "share".into(),
            app: draft.app_id,
            from: ctx.key().clone(),
            to: Vec::new(),
            summary: draft.summary,
            offer: None,
            open: vec![draft.payload_ref],
            actions: Vec::new(),
            expires_at,
            ext: Default::default(),
            extra: Default::default(),
        })
        .validate()
        .map_err(|_| ShareFailure::InvalidShare)?;

        ctx.ensure_hydrated()
            .await
            .map_err(|_| ShareFailure::Failed)?;
        let mut recipients = HashSet::new();
        let mut expanded = HashSet::new();
        for selected in draft.recipients {
            match selected {
                ShareRecipient::Friend { peer } => {
                    recipients.insert(canonical(&peer).ok_or(ShareFailure::InvalidShare)?);
                }
                ShareRecipient::Group { group } if expanded.insert(group.clone()) => {
                    let members = groups::owned_members(ctx, &group)
                        .await
                        .map_err(|_| ShareFailure::Failed)?
                        .filter(|members| !members.is_empty())
                        .ok_or(ShareFailure::GroupUnavailable)?;
                    recipients.extend(members);
                }
                ShareRecipient::Group { .. } => {}
            }
        }
        let limit = SocialLimitName::Shares;
        let max = ctx
            .options
            .limits
            .get(limit)
            .min(policy.max_recipients() as usize);
        if recipients.len() > max {
            ctx.note_limit(limit);
            return Err(LimitReached {
                limit,
                max,
                current: recipients.len(),
            }
            .into());
        }
        if !all_friends(ctx, &recipients).await? {
            return Err(ShareFailure::NotAFriend);
        }
        Err(ShareFailure::Unreachable)
    }

    /// host-only intake. `from` must already be authenticated by the caller; this is not a wire handler.
    pub async fn receive(
        &self,
        from: &PeerKey,
        mut item: InboxItemDelivery,
    ) -> Result<InsertResult, ShareFailure> {
        let ctx = &self.0.inner;
        let now = ctx.options.clock.now().get();
        let from = canonical(from).ok_or(ShareFailure::InvalidShare)?;
        if item.kind != "share"
            || item.offer.is_some()
            || RecordId::new(item.source_item_id.clone()).is_err()
            || canonical(&item.from).as_ref() != Some(&from)
            || !matches!(item.to.as_slice(), [to] if canonical(to).as_ref() == Some(ctx.key()))
            || !matches!(item.open.as_slice(), [link] if has_url(link))
            || !item
                .actions
                .iter()
                .all(|action| matches!(action, InboxAction::Open | InboxAction::Dismiss))
        {
            return Err(ShareFailure::InvalidShare);
        }
        ctx.ensure_hydrated()
            .await
            .map_err(|_| ShareFailure::Failed)?;
        if !all_friends(ctx, &HashSet::from([from.clone()])).await? {
            return Err(ShareFailure::NotAFriend);
        }
        UnixMillis::new(item.expires_at).map_err(|_| ShareFailure::InvalidShare)?;
        if item.expires_at <= now {
            return Err(ShareFailure::Expired);
        }
        item.from = from;
        item.to = vec![ctx.key().clone()];
        let result = receive_local(&item, now, &ctx.inbox(), ctx.key())
            .await
            .map_err(|error| match error {
                InboxError::Store(InboxStoreError::Unavailable) => ShareFailure::Failed,
                _ => ShareFailure::InvalidShare,
            })?;
        if result == InsertResult::Inserted {
            self.0.inbox().refresh();
        }
        Ok(result)
    }

    pub async fn list(&self, filter: ShareFilter) -> Result<InboxPage, PeerError> {
        use InboxEntryState::{Dismissed, Read, Unread};
        use InboxSelection::{Many, One};
        let dismissed = filter.dismissed.unwrap_or(false);
        let state = match (dismissed, filter.unread) {
            (true, _) => One(Dismissed),
            (false, Some(true)) => One(Unread),
            (false, Some(false)) => One(Read),
            (false, None) => Many(vec![Unread, Read]),
        };
        self.0
            .inbox()
            .list(InboxListOptions {
                filter: InboxFilter {
                    kind: Some(One("share".into())),
                    state: Some(state),
                    app: filter.app.map(One),
                    handled: dismissed.then_some(true),
                },
                limit: filter.limit,
                after: filter.after,
            })
            .await
    }

    pub async fn mark_read(&self, id: &str) -> InboxResult {
        self.0
            .inbox()
            .set_share_state(id, InboxEntryState::Read, false)
            .await
    }

    pub async fn dismiss(&self, id: &str) -> InboxResult {
        self.0
            .inbox()
            .set_share_state(id, InboxEntryState::Dismissed, false)
            .await
    }

    pub async fn restore(&self, id: &str) -> InboxResult {
        self.0
            .inbox()
            .set_share_state(id, InboxEntryState::Read, true)
            .await
    }
}

fn canonical(key: &PeerKey) -> Option<PeerKey> {
    PeerKey::parse(&key.canonical_text().ok()?).ok()
}

fn has_url(link: &OpenLink) -> bool {
    match link {
        OpenLink::App { url, .. } | OpenLink::Web { url, .. } => !url.trim().is_empty(),
    }
}

async fn all_friends(ctx: &Context, peers: &HashSet<PeerKey>) -> Result<bool, ShareFailure> {
    let social = ctx
        .read(ctx.scope(peers))
        .await
        .map_err(|_| ShareFailure::Failed)?;
    Ok(peers.iter().all(|peer| {
        peer != ctx.key() && limits::live_edge(&social, peer).is_some_and(limits::is_friend)
    }))
}

pub(in crate::peer) async fn receive_local(
    item: &InboxItemDelivery,
    now: i64,
    store: &dyn crate::inbox::InboxStore,
    local: &PeerKey,
) -> Result<InsertResult, InboxError> {
    struct LocalKey<'a>(&'a PeerKey);
    #[async_trait]
    impl OwnKeyStore for LocalKey<'_> {
        async fn list(&self) -> Result<Vec<PeerKey>, InboxStoreError> {
            Ok(vec![self.0.clone()])
        }
    }
    receive_delivery(item, now, store, &LocalKey(local)).await
}
