use crate::{
    identity::PeerKey,
    social::{
        DeltaOperation, RecordId, SocialDelta, SocialError, SocialLimitName, SocialRecordKind,
        SocialTransaction, UnixMillis,
    },
};

use super::{devices::sync, timers::Timer, Context, PeerError, State};

const DAY_MS: i64 = 86_400_000;

pub(super) fn social_error(error: PeerError) -> SocialError {
    match error {
        PeerError::Social(error) => error,
        error => SocialError::InvalidRecord {
            field: "ignored_identity".to_owned(),
            reason: error.to_string(),
        },
    }
}

impl Context {
    fn retention_cutoff(&self, limit: SocialLimitName, now: UnixMillis) -> i64 {
        now.get() - self.options.limits.get(limit) as i64 * DAY_MS
    }

    // access intake can reuse this check once it has verified the requester.
    pub(super) async fn is_ignored_identity(
        &self,
        tx: &mut dyn SocialTransaction,
        requester: &PeerKey,
        now: UnixMillis,
    ) -> Result<bool, PeerError> {
        sync::ignored_since(
            tx,
            requester,
            self.retention_cutoff(SocialLimitName::IgnoredIdentityRetentionDays, now),
        )
        .await
    }

    pub(super) fn request_suppressed(&self) {
        self.requests_suppressed
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }

    pub(super) async fn start_retention(&self, state: &mut State) {
        let now = self.options.clock.now();
        if let (Some(ctx), Ok(next)) = (self.weak.upgrade(), UnixMillis::new(now.get() + DAY_MS)) {
            state.timers.retention = Some(ctx.schedule(next, Timer::RequestRetention));
        }
        if let Err(error) = self.prune_request_history(state, now).await {
            self.finding("request_retention_failed", error);
        }
    }

    async fn prune_request_history(&self, state: &State, now: UnixMillis) -> Result<(), PeerError> {
        let since = self.retention_cutoff(SocialLimitName::ResolvedRequestRetentionDays, now);
        let mut tx = self.options.store.begin().await?;
        let result = async {
            let snapshot = tx.load(&self.scope(state.known.iter())).await?;
            let operations = snapshot
                .pending_requests
                .iter()
                .map(|row| {
                    (
                        SocialRecordKind::PendingRequest,
                        &row.envelope,
                        &row.body.status,
                    )
                })
                .chain(snapshot.outbound_requests.iter().map(|row| {
                    (
                        SocialRecordKind::OutboundRequest,
                        &row.envelope,
                        &row.body.status,
                    )
                }))
                .filter(|(_, envelope, status)| {
                    !envelope.is_deleted() && envelope.updated_at <= since && status.resolved()
                })
                .map(|(record_kind, envelope, _)| {
                    Ok(DeltaOperation::Tombstone {
                        record_kind,
                        id: RecordId::new(&envelope.id).map_err(PeerError::Invalid)?,
                        expected_rev: envelope.rev,
                        deleted_at: now,
                    })
                })
                .collect::<Result<Vec<_>, PeerError>>()?;
            let pruned = !operations.is_empty();
            if pruned {
                tx.apply(SocialDelta {
                    operations,
                    ..SocialDelta::default()
                })
                .await?;
            }
            let ignored_since =
                self.retention_cutoff(SocialLimitName::IgnoredIdentityRetentionDays, now);
            let markers = self.prune_ignored(tx.as_mut(), ignored_since, now).await?;
            Ok::<_, PeerError>((pruned, markers))
        }
        .await;
        match result {
            Ok((pruned, markers)) if pruned || !markers.is_empty() => {
                tx.commit().await?;
                if pruned {
                    self.capture_local_change(state).await;
                }
                self.queue_sync(markers);
                Ok(())
            }
            other => {
                tx.rollback().await;
                other.map(|_| ())
            }
        }
    }
}
