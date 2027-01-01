use std::sync::Arc;

use serde::Serialize;
use tokio::task::JoinSet;

use crate::{
    acl::Resource,
    devices::{DeviceOpKind, DeviceStatus},
    error::StoreError,
    identity::PeerKey,
    lychgate_admin::resource::{AdminResource, AdminResourceKind},
    peer::Stream,
    protocol::kinds::app_membership::{MembershipMessage, VERSION},
    social::{Reachability, UnixMillis},
};

use super::{
    super::{devices::AppDeviceIdentity, frame, Context, PeerCore, PeerError},
    joined_apps, CloseStream,
};

const UNREACHABLE: PeerError = PeerError::Invalid("app authority is unreachable");
const UNCONFIRMED: PeerError = PeerError::Invalid("app leave was not confirmed");
const MAX_REPLY_BYTES: usize = 4096;
/// joined-app access checks in flight at once during one recheck pass.
const RECHECK_CONCURRENCY: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::peer) enum AppAccessStatus {
    Granted,
    NoAccess,
    Unconfirmed,
}

impl PeerCore {
    /// leaves one joined app at the exact authority; keeps the local join without confirmation.
    pub async fn leave_app(&self, authority: &PeerKey, app: &str) -> Result<(), PeerError> {
        let ctx = &self.inner;
        if authority == ctx.key()
            || !joined_apps::contains(ctx.options.store.as_ref(), authority, app).await?
        {
            return Err(PeerError::Invalid("app is not joined at this authority"));
        }
        let request = MembershipMessage::LeaveRequest {
            v: VERSION,
            request_id: ctx.options.ids.next("app-leave"),
            app: app.to_owned(),
        };
        match ctx.exchange_membership(authority, request).await? {
            MembershipMessage::LeaveReply { left: true, .. } => {
                self.remove_joined_app(authority, app).await
            }
            MembershipMessage::LeaveReply { left: false, .. } => {
                Err(PeerError::Invalid("app leave refused"))
            }
            _ => Err(UNCONFIRMED),
        }
    }

    pub(in crate::peer) async fn check_app_access(
        &self,
        authority: &PeerKey,
        app: &str,
    ) -> Result<AppAccessStatus, PeerError> {
        self.inner.check_app_access(authority, app, false).await
    }
}

impl Context {
    async fn own_device_active(&self) -> Result<bool, PeerError> {
        Ok(self
            .active_devices(self.key())
            .await?
            .contains(self.options.signer.key()))
    }

    async fn may_check_app_authority(&self, authority: &PeerKey) -> Result<bool, PeerError> {
        Ok(self.app_peer_allowed(authority).await?
            && self.active_devices(authority).await?.contains(authority)
            && self
                .active_devices(self.key())
                .await?
                .contains(self.options.signer.key())
            && match self.app_device_identity(authority, None).await? {
                AppDeviceIdentity::Active(identity) => &identity == authority,
                AppDeviceIdentity::Unproven => true,
                AppDeviceIdentity::Refused => false,
            })
    }

    async fn exchange_membership(
        &self,
        authority: &PeerKey,
        request: MembershipMessage,
    ) -> Result<MembershipMessage, PeerError> {
        let friend_status = matches!(&request, MembershipMessage::FriendStatusRequest { .. });
        let frame = frame::encode_app_membership(&request)?;
        let deadline =
            UnixMillis::new(self.options.clock.now().get() + 5_000).map_err(PeerError::Invalid)?;
        let (expire, expired) = tokio::sync::oneshot::channel();
        let _cancel = self
            .options
            .clock
            .schedule(
                deadline,
                Box::new(move || {
                    let _ = expire.send(());
                }),
            )
            .on_drop();
        tokio::select! {
            biased;
            _ = self.network_stopped.cancelled() => Err(UNREACHABLE),
            _ = expired => Err(UNREACHABLE),
            result = async {
                self.ensure_hydrated().await?;
                if (friend_status && !self.own_device_active().await?)
                    || (!friend_status && !self.may_check_app_authority(authority).await?)
                {
                    return Err(UNREACHABLE);
                }
                let stream = self.dial(authority).await.map_err(|_| UNREACHABLE)?;
                let _close = CloseStream(stream.as_ref());
                let state = self.state.lock().await;
                self.announce_devices(&state, authority, stream.as_ref()).await?;
                drop(state);
                stream.send(frame).await.map_err(|_| UNREACHABLE)?;
                let bytes = stream.next_frame().await.map_err(|_| UNREACHABLE)?.ok_or(UNCONFIRMED)?;
                // one bounded, correlated reply on the caller-opened stream is not unsolicited traffic.
                if bytes.len() > MAX_REPLY_BYTES
                    || (!friend_status && !self.may_check_app_authority(authority).await?)
                    || (friend_status && !self.own_device_active().await?)
                {
                    return Err(UNCONFIRMED);
                }

                match frame::decode_wire(&bytes) {
                    Ok(frame::WireMessage::AppMembership(reply)) if reply.route() == request.route() => Ok(reply),
                    _ => Err(UNCONFIRMED),
                }
            } => result,
        }
    }

    #[cfg(feature = "backup")]
    pub(in crate::peer::core) async fn check_restored_friend(
        &self,
        authority: &PeerKey,
    ) -> Result<Option<bool>, PeerError> {
        let request = MembershipMessage::FriendStatusRequest {
            v: VERSION,
            request_id: self.options.ids.next("restore-friend-status"),
        };
        match self.exchange_membership(authority, request).await {
            Ok(MembershipMessage::FriendStatusReply { still_friends, .. }) => {
                Ok(Some(still_friends))
            }
            Ok(_) | Err(PeerError::Invalid(_)) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub(in crate::peer::core) async fn check_app_access(
        &self,
        authority: &PeerKey,
        app: &str,
        joined_only: bool,
    ) -> Result<AppAccessStatus, PeerError> {
        use AppAccessStatus::*;
        if authority == self.key() {
            return Ok(Unconfirmed);
        }
        let revision = joined_apps::revision(self.options.store.as_ref(), authority, app).await?;
        if joined_only && revision.is_none() {
            return Ok(Unconfirmed);
        }
        let request = MembershipMessage::AccessRequest {
            v: VERSION,
            request_id: self.options.ids.next("app-access"),
            app: app.to_owned(),
        };
        match self.exchange_membership(authority, request).await {
            Ok(MembershipMessage::AccessReply {
                has_access: true, ..
            }) => Ok(Granted),
            Ok(MembershipMessage::AccessReply {
                has_access: false, ..
            }) => {
                if let Some(revision) = revision {
                    if !joined_apps::forget_if_current(self, authority, app, revision).await? {
                        return Ok(Unconfirmed);
                    }
                }
                Ok(NoAccess)
            }
            Err(PeerError::Invalid(_)) | Ok(_) => Ok(Unconfirmed),
            Err(error) => Err(error),
        }
    }

    /// rechecks joined apps a few at a time, so one silent authority waits out only its own
    /// timeout; findings are recorded in list order once the pass is done.
    pub(in crate::peer::core) async fn recheck_joined_apps(
        self: &Arc<Self>,
        authority: Option<&PeerKey>,
    ) -> Result<(), PeerError> {
        let _rechecking = self.app_access_recheck.lock().await;
        if self.network_stopped.is_cancelled() {
            return Ok(());
        }
        let mut joined = joined_apps::list(self.options.store.as_ref())
            .await?
            .into_iter()
            .filter(|joined| authority.is_none_or(|peer| peer == &joined.authority))
            .enumerate();
        let (mut checks, mut failures) = (JoinSet::new(), Vec::new());
        loop {
            while checks.len() < RECHECK_CONCURRENCY {
                let Some((index, joined)) = joined.next() else {
                    break;
                };
                let ctx = self.clone();
                checks.spawn_on(
                    async move {
                        let checked = ctx
                            .check_app_access(&joined.authority, &joined.app, true)
                            .await;
                        (index, checked.err().map(|error| error.to_string()))
                    },
                    &self.runtime,
                );
            }
            match checks.join_next().await {
                Some(Ok((index, Some(error)))) => failures.push((index, error)),
                Some(Ok(_)) => {}
                Some(Err(error)) => failures.push((usize::MAX, error.to_string())),
                None => break,
            }
        }
        failures.sort();
        for (_, error) in failures {
            self.finding("app_access_check_failed", error);
        }
        Ok(())
    }

    pub(in crate::peer::core) async fn receive_app_membership(
        &self,
        device: &PeerKey,
        message: MembershipMessage,
        stream: &dyn Stream,
    ) -> Result<(), PeerError> {
        let reply = match message {
            MembershipMessage::LeaveRequest {
                request_id, app, ..
            } => {
                let resource = AdminResource {
                    kind: AdminResourceKind::App,
                    id: app.clone(),
                };
                let left = self.leave_grant(device, &resource).await?;
                MembershipMessage::LeaveReply {
                    v: VERSION,
                    request_id,
                    app,
                    left,
                }
            }
            MembershipMessage::AccessRequest {
                request_id, app, ..
            } => {
                let Some(has_access) = self.app_access_grant(device, &app).await? else {
                    return Ok(());
                };
                MembershipMessage::AccessReply {
                    v: VERSION,
                    request_id,
                    app,
                    has_access,
                }
            }
            MembershipMessage::FriendStatusRequest { request_id, .. } => {
                let Some(identity) = self.verified_recovered_identity(device).await? else {
                    return Ok(());
                };
                let snapshot = self.read(self.scope([&identity])).await?;
                let still_friends = snapshot.edges.iter().any(|edge| {
                    edge.peer_key.as_ref() == Some(&identity)
                        && edge.deleted_at.is_none()
                        && matches!(
                            edge.status,
                            crate::friend::FriendStatus::Accepted
                                | crate::friend::FriendStatus::Allowed
                        )
                });
                MembershipMessage::FriendStatusReply {
                    v: VERSION,
                    request_id,
                    still_friends,
                }
            }
            _ => return Ok(()),
        };
        stream.send(frame::encode_app_membership(&reply)?).await?;
        Ok(())
    }

    async fn verified_recovered_identity(
        &self,
        device: &PeerKey,
    ) -> Result<Option<PeerKey>, PeerError> {
        let Some(options) = &self.options.devices else {
            return Ok(None);
        };
        let identity = match self.app_device_identity(device, None).await? {
            AppDeviceIdentity::Active(identity) => identity,
            AppDeviceIdentity::Unproven | AppDeviceIdentity::Refused => return Ok(None),
        };
        let history = options.ops.list(&identity).await?;
        let recovered = history
            .iter()
            .any(|op| op.statement.kind == DeviceOpKind::RecoverKey && &op.statement.key == device);
        Ok(recovered.then_some(identity))
    }

    async fn app_access_grant(
        &self,
        device: &PeerKey,
        app: &str,
    ) -> Result<Option<bool>, PeerError> {
        let Some(host) = &self.options.resource_host else {
            return Ok(None);
        };
        let resource = Resource::app(app);
        match host.policy(&resource).await {
            Ok(_) => {}
            Err(StoreError::NotFound) => return Ok(None),
            Err(error) => return Err(error.into()),
        }
        // sibling sync takes state before the device directory.
        let state = self.state.lock().await;
        if state.reachability == Reachability::Nobody {
            return Ok(None);
        }
        let _directory = self.directory.gate.lock().await;
        let identity = match self.app_device_identity(device, None).await? {
            AppDeviceIdentity::Active(identity) => identity,
            // a friend's linked device announced its history first and resolves above; any other
            // unproven key is asked about as itself, so a stranger hears no rather than nothing.
            AppDeviceIdentity::Unproven => device.clone(),
            AppDeviceIdentity::Refused => return Ok(Some(false)),
        };
        if &identity == self.key() || !self.app_peers_unblocked(&[device, &identity]).await? {
            return Ok(Some(false));
        }
        let now = self.options.clock.now().get().div_euclid(1000);
        Ok(Some(
            host.live_role(&resource, &identity, now).await?.is_some(),
        ))
    }

    async fn leave_grant(
        &self,
        device: &PeerKey,
        resource: &AdminResource,
    ) -> Result<bool, PeerError> {
        let Some(host) = &self.options.admin_authority else {
            return Ok(false);
        };
        if host
            .resources()
            .iter()
            .filter(|owned| *owned == resource)
            .count()
            != 1
            || device == self.key()
            || !self.app_peer_allowed(device).await?
        {
            return Ok(false);
        }
        // the host binding identifies the caller; a known directory revocation vetoes it.
        let _directory = self.directory.gate.lock().await;
        if let Some(options) = &self.options.devices {
            let mut found = false;
            for identity in options.ops.identities().await? {
                let Some(set) = self.device_set(&identity).await? else {
                    continue;
                };
                if let Some(entry) = set.devices.iter().find(|entry| &entry.key == device) {
                    if found
                        || set.retired
                        || entry.status != DeviceStatus::Active
                        || &identity == self.key()
                        || !self.app_peers_unblocked(&[&identity]).await?
                    {
                        return Ok(false);
                    }
                    found = true;
                } else if &identity == device {
                    return Ok(false);
                }
            }
        }
        let Ok(Some(session)) = host.acquire(resource, device).await else {
            return Ok(false);
        };
        Ok(session.identity() == device
            && session.resource_kind() == AdminResourceKind::App
            && session
                .leave_app(self.options.clock.now().get().div_euclid(1000))
                .await
                .is_ok())
    }
}
