use crate::{
    devices::DeviceStatus,
    identity::PeerKey,
    lychgate_admin::resource::{AdminResource, AdminResourceKind},
    peer::Stream,
    protocol::kinds::app_leave::{LeaveMessage, VERSION},
    social::UnixMillis,
};

use super::{
    super::{frame, Context, PeerCore, PeerError},
    joined_apps, CloseStream,
};

const UNREACHABLE: PeerError = PeerError::Invalid("app authority is unreachable");
const UNCONFIRMED: PeerError = PeerError::Invalid("app leave was not confirmed");

impl PeerCore {
    /// leaves one joined app at the exact authority; keeps the local join without confirmation.
    pub async fn leave_app(&self, authority: &PeerKey, app: &str) -> Result<(), PeerError> {
        let ctx = &self.inner;
        if authority == ctx.key()
            || !joined_apps::contains(ctx.options.store.as_ref(), authority, app).await?
        {
            return Err(PeerError::Invalid("app is not joined at this authority"));
        }
        ctx.ensure_hydrated().await?;
        if !ctx.app_peer_allowed(authority).await?
            || !ctx.active_devices(authority).await?.contains(authority)
            || !ctx
                .active_devices(ctx.key())
                .await?
                .contains(ctx.options.signer.key())
        {
            return Err(UNREACHABLE);
        }
        let request_id = ctx.options.ids.next("app-leave");
        let request = frame::encode_app_leave(LeaveMessage::Request {
            v: VERSION,
            request_id: request_id.clone(),
            app: app.to_owned(),
        })?;
        let deadline =
            UnixMillis::new(ctx.options.clock.now().get() + 5_000).map_err(PeerError::Invalid)?;
        let (expire, expired) = tokio::sync::oneshot::channel();
        let _cancel = ctx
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
            _ = ctx.network_stopped.cancelled() => Err(UNREACHABLE),
            _ = expired => Err(UNREACHABLE),
            result = async {
                let stream = ctx.dial(authority).await.map_err(|_| UNREACHABLE)?;
                let _close = CloseStream(stream.as_ref());
                stream.send(request).await.map_err(|_| UNREACHABLE)?;
                let bytes = stream.next_frame().await.map_err(|_| UNREACHABLE)?.ok_or(UNCONFIRMED)?;
                if !ctx.budget_frame(authority, &bytes).await {
                    return Err(UNCONFIRMED);
                }
                match frame::decode_wire(&bytes) {
                    Ok(frame::WireMessage::AppLeave(LeaveMessage::Reply { request_id: id, app: reply_app, left, .. }))
                        if id == request_id && reply_app == app =>
                    {
                        if left { Ok(()) } else { Err(PeerError::Invalid("app leave refused")) }
                    }
                    _ => Err(UNCONFIRMED),
                }
            } => result,
        }?;
        self.remove_joined_app(authority, app).await
    }
}

impl Context {
    pub(in crate::peer::core) async fn receive_app_leave(
        &self,
        device: &PeerKey,
        message: LeaveMessage,
        stream: &dyn Stream,
    ) -> Result<(), PeerError> {
        let LeaveMessage::Request {
            request_id, app, ..
        } = message
        else {
            return Ok(());
        };
        let resource = AdminResource {
            kind: AdminResourceKind::App,
            id: app.clone(),
        };
        let left = self.leave_grant(device, &resource).await?;
        stream
            .send(frame::encode_app_leave(LeaveMessage::Reply {
                v: VERSION,
                request_id,
                app,
                left,
            })?)
            .await?;
        Ok(())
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
                        || !self.app_peer_allowed(&identity).await?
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
