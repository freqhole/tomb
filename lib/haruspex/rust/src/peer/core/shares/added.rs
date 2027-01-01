//! the admin-added notice: one informational inbox item to a person an app admin let in without a
//! request. it rides the inbox-item wire and the outbox; it grants nothing and changes no access.

use async_trait::async_trait;

use crate::{
    acl::{Resource, Role},
    error::StoreError,
    identity::PeerKey,
    inbox::{
        DeliveryStatus, InboxAction, InboxDeliveryError, InboxDeliveryPort, InboxError,
        InboxItemDelivery, InboxStoreError, InboxSummary, InsertResult,
    },
    knock::KnockStatus,
    social::RecordId,
};

use super::{
    super::{
        access::AppAccessStatus,
        outbox::{OutboxDelivery, OutboxDraft, OutboxError, OutboxHandler, OutboxItem},
        Context, PeerAccess, PeerError,
    },
    canonical, direct, receive_local, ShareFailure,
};

/// the outbox kind and the inbox item kind; an older build refuses the item as an invalid share.
pub(in crate::peer::core) const APP_ADDED: &str = "app-added";

pub(in crate::peer::core) struct AddedOutbox;

impl PeerAccess<'_> {
    /// queues one `app-added` notice to `identity` after an explicit admin grant on `app`.
    /// knock decisions and invite redeems never call this. returns false, queueing nothing,
    /// when the identity holds no live role here, still has an open knock on the app, or the
    /// same grant was already noticed.
    pub async fn notify_app_added(&self, identity: &PeerKey, app: &str) -> Result<bool, PeerError> {
        let ctx = self
            .0
            .weak
            .upgrade()
            .ok_or(PeerError::Invalid("peer is closed"))?;
        let host = ctx
            .options
            .resource_host
            .as_deref()
            .ok_or(PeerError::Invalid("this peer hosts no apps"))?;
        let identity = canonical(identity).ok_or(PeerError::Invalid("invalid identity"))?;
        let resource = Resource::app(app);
        match host.policy(&resource).await {
            Ok(_) => {}
            Err(StoreError::NotFound) => return Err(PeerError::Invalid("app is not hosted here")),
            Err(error) => return Err(error.into()),
        }
        if &identity == ctx.key() {
            return Ok(false);
        }
        let now = ctx.options.clock.now().get().div_euclid(1000);
        let Some(grant) = host.standing(&resource, &identity).await?.filter(|grant| {
            grant.role >= Role::Viewer
                && grant.removed_at.is_none()
                && grant.expires_at.is_none_or(|end| end > now)
        }) else {
            return Ok(false);
        };
        let text = identity
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid identity"))?;
        if let Some(knocks) = ctx.options.knock_store.as_deref() {
            let open = knocks.list_pending().await?.into_iter().any(|row| {
                row.status == KnockStatus::Pending
                    && row.app_request(app)
                    && (row.node_id == text
                        || row
                            .metadata
                            .as_ref()
                            .and_then(|metadata| metadata["identity"].as_str())
                            == Some(text.as_str()))
            });
            if open {
                return Ok(false);
            }
        }
        // one id per grant: a replayed call finds the item already queued.
        let draft = OutboxDraft {
            id: format!("{APP_ADDED}:{app}:{text}:{}", grant.granted_at),
            kind: APP_ADDED.into(),
            target: identity,
            payload_ref: app.to_owned(),
            expires_at: None,
        };
        ctx.outbox_start().await?;
        let mut tx = ctx.options.store.begin().await?;
        match ctx.outbox_insert(tx.as_mut(), draft).await {
            Ok(item) => {
                tx.commit().await?;
                ctx.outbox_committed(item).await?;
                Ok(true)
            }
            Err(PeerError::Outbox(OutboxError::Invalid("outbox id already exists"))) => {
                tx.rollback().await;
                Ok(false)
            }
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }
}

#[async_trait]
impl OutboxHandler for AddedOutbox {
    async fn send(&self, ctx: &Context, item: &OutboxItem) -> OutboxDelivery {
        // a grant removed before the notice went out leaves nothing to say.
        let live = match ctx.options.resource_host.as_deref() {
            Some(host) => {
                let now = ctx.options.clock.now().get().div_euclid(1000);
                host.live_role(&Resource::app(item.payload_ref.as_str()), &item.target, now)
                    .await
            }
            None => Ok(None),
        };
        match live {
            Ok(Some(_)) => {}
            Ok(None) => return OutboxDelivery::Cancelled,
            Err(error) => return OutboxDelivery::Retry(error.to_string()),
        }
        let notice = InboxItemDelivery {
            source_item_id: item.id.clone(),
            kind: APP_ADDED.into(),
            app: item.payload_ref.clone(),
            from: ctx.key().clone(),
            to: vec![item.target.clone()],
            summary: InboxSummary::new(item.payload_ref.clone()),
            offer: None,
            open: Vec::new(),
            actions: vec![InboxAction::Dismiss],
            expires_at: item.expires_at.get(),
            ext: Default::default(),
            extra: Default::default(),
        };
        match direct::DirectInboxDelivery(ctx)
            .deliver(&notice, &item.target)
            .await
        {
            Ok(DeliveryStatus::Delivered) => OutboxDelivery::Accepted,
            // direct only: no relay hub carries this notice, so it waits for the person.
            Ok(DeliveryStatus::Deferred) | Err(InboxDeliveryError::TransportUnavailable) => {
                OutboxDelivery::Retry("unreachable".into())
            }
            Err(InboxDeliveryError::ReceiveFailed) => OutboxDelivery::Retry("failed".into()),
            // an older build refuses the kind; a refusal is final and is not a failure row.
            Err(_) => OutboxDelivery::Cancelled,
        }
    }
}

impl Context {
    /// takes an `app-added` notice only when the sender is the authenticated authority of the
    /// app and it confirms this identity's access; the check reads and grants nothing.
    pub(super) async fn receive_app_added(
        &self,
        from: &PeerKey,
        mut item: InboxItemDelivery,
    ) -> Result<InsertResult, ShareFailure> {
        let from = canonical(from).ok_or(ShareFailure::InvalidShare)?;
        if item.kind != APP_ADDED
            || item.app.is_empty()
            || &from == self.key()
            || item.offer.is_some()
            || !item.open.is_empty()
            || RecordId::new(item.source_item_id.clone()).is_err()
            || canonical(&item.from).as_ref() != Some(&from)
            || !matches!(item.to.as_slice(), [to] if canonical(to).as_ref() == Some(self.key()))
            || !item
                .actions
                .iter()
                .all(|action| matches!(action, InboxAction::Dismiss))
        {
            return Err(ShareFailure::InvalidShare);
        }
        crate::social::UnixMillis::new(item.expires_at).map_err(|_| ShareFailure::InvalidShare)?;
        let now = self.options.clock.now().get();
        if item.expires_at <= now {
            return Err(ShareFailure::Expired);
        }
        self.ensure_hydrated()
            .await
            .map_err(|_| ShareFailure::Failed)?;
        match self.check_app_access(&from, &item.app, false).await {
            Ok(AppAccessStatus::Granted) => {}
            Ok(AppAccessStatus::NoAccess) => return Err(ShareFailure::InvalidShare),
            Ok(AppAccessStatus::Unconfirmed) => return Err(ShareFailure::Unreachable),
            Err(_) => return Err(ShareFailure::Failed),
        }
        item.from = from;
        item.to = vec![self.key().clone()];
        let result = receive_local(&item, now, &self.inbox(), self.key())
            .await
            .map_err(|error| match error {
                InboxError::Store(InboxStoreError::Unavailable) => ShareFailure::Failed,
                _ => ShareFailure::InvalidShare,
            })?;
        if result == InsertResult::Inserted {
            self.changed();
        }
        Ok(result)
    }
}

#[cfg(all(test, feature = "test-utils"))]
mod tests {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };

    use super::*;
    use crate::{
        identity::Ed25519Signer,
        peer::{PeerCore, PeerOptions},
        social::{
            MemorySocialStore, SenderProfile, SocialStore, SocialStoreError, SocialTransaction,
        },
        testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
    };

    struct Store {
        inner: MemorySocialStore,
        fail: AtomicBool,
    }

    #[async_trait]
    impl SocialStore for Store {
        async fn begin(&self) -> Result<Box<dyn SocialTransaction>, SocialStoreError> {
            if self.fail.load(Ordering::SeqCst) {
                return Err(SocialStoreError::Unavailable {
                    operation: "test store unavailable".into(),
                });
            }
            self.inner.begin().await
        }
    }

    #[tokio::test]
    async fn added_intake_distinguishes_unreachable_authority_from_local_failure() {
        let signer = Arc::new(Ed25519Signer::from_seed(&[101; 32]));
        let authority = Ed25519Signer::from_seed(&[102; 32]);
        let store = Arc::new(Store {
            inner: MemorySocialStore::new(signer.key().clone()).unwrap(),
            fail: AtomicBool::new(false),
        });
        let network = LoopbackNetwork::default();
        let peer = PeerCore::open(PeerOptions::new(
            SenderProfile {
                name: "nancy".into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            store.clone(),
            Arc::new(network.transport_for(signer.key().clone())),
            signer,
            Arc::new(ManualClock::default()),
            Arc::new(SeqIds::new("added-intake")),
        ))
        .unwrap();
        peer.inner.ensure_hydrated().await.unwrap();
        let item = InboxItemDelivery {
            source_item_id: "grant-1".into(),
            kind: APP_ADDED.into(),
            app: "garden".into(),
            from: authority.key().clone(),
            to: vec![peer.inner.key().clone()],
            summary: InboxSummary::new("garden"),
            offer: None,
            open: Vec::new(),
            actions: vec![InboxAction::Dismiss],
            expires_at: 1_700_000_060_000,
            ext: Default::default(),
            extra: Default::default(),
        };
        assert_eq!(
            peer.inner
                .receive_app_added(authority.key(), item.clone())
                .await,
            Err(ShareFailure::Unreachable)
        );
        store.fail.store(true, Ordering::SeqCst);
        assert_eq!(
            peer.inner.receive_app_added(authority.key(), item).await,
            Err(ShareFailure::Failed)
        );
    }
}
