//! one direct admin exchange for an explicit shell route; authorization stays on the host.

use serde_json::Value;

use crate::{
    identity::PeerKey,
    peer::admin::AdminError,
    protocol::kinds::admin::{self, AdminMessage, AdminResult},
    social::{Reachability, UnixMillis},
};

use super::{
    super::{devices::AppDeviceIdentity, frame, PeerCore},
    CloseStream, PeerAccess,
};

impl PeerAccess<'_> {
    /// whether `device` is one of the authority's own devices; only those see the full trust
    /// of an app request.
    pub(crate) async fn own_admin_device(&self, device: &PeerKey) -> Result<bool, AdminError> {
        let ctx = self.0;
        if device == ctx.options.signer.key() || device == ctx.key() {
            return Ok(true);
        }
        Ok(matches!(
            ctx.app_device_identity(device, None)
                .await
                .map_err(|_| AdminError::Failed)?,
            AppDeviceIdentity::Active(identity) if &identity == ctx.key()
        ))
    }

    /// the friends who said they know the requester behind a pending app knock.
    pub(crate) async fn knock_mutual_friends(
        &self,
        knock: &uuid::Uuid,
    ) -> Result<Vec<String>, AdminError> {
        self.0
            .knock_mutual_names(knock)
            .await
            .map_err(|_| AdminError::Failed)
    }
    pub(crate) async fn admin_binding(
        &self,
        device: &PeerKey,
    ) -> Result<(PeerKey, tokio::sync::MutexGuard<'_, ()>), AdminError> {
        let ctx = self.0;
        let local = device == ctx.options.signer.key();
        // device sync takes state before the directory gate.
        let state = if local {
            None
        } else {
            Some(ctx.state.lock().await)
        };
        if state
            .as_ref()
            .is_some_and(|state| state.reachability == Reachability::Nobody)
        {
            return Err(AdminError::NotAdmin);
        }
        let gate = ctx.directory.gate.lock().await;
        let identity = match ctx
            .app_device_identity(device, None)
            .await
            .map_err(|_| AdminError::Failed)?
        {
            AppDeviceIdentity::Active(identity) => identity,
            AppDeviceIdentity::Unproven => device.clone(),
            AppDeviceIdentity::Refused => return Err(AdminError::NotAdmin),
        };
        if local {
            if &identity != ctx.key() {
                return Err(AdminError::NotAdmin);
            }
        } else if !ctx
            .app_peers_unblocked(&[device, &identity])
            .await
            .map_err(|_| AdminError::Failed)?
        {
            return Err(AdminError::NotAdmin);
        }
        Ok((identity, gate))
    }
}

impl PeerCore {
    pub(in crate::peer) async fn admin_via(
        &self,
        authority: &PeerKey,
        params: Value,
    ) -> Option<Value> {
        let request = frame::encode_admin(AdminMessage::Request {
            v: admin::VERSION,
            method: admin::METHOD.into(),
            params,
        })
        .ok()?;
        let ctx = &self.inner;
        let deadline = UnixMillis::new(ctx.options.clock.now().get() + 10_000).ok()?;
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
            _ = ctx.network_stopped.cancelled() => None,
            _ = expired => None,
            result = async {
                ctx.ensure_hydrated().await.ok()?;
                if ctx.state.lock().await.reachability == Reachability::Nobody
                    || !ctx.may_dial_admin(authority).await.ok()?
                {
                    return None;
                }
                let stream = ctx.dial(authority).await.ok()?;
                let _close = CloseStream(stream.as_ref());
                if ctx.state.lock().await.reachability == Reachability::Nobody
                    || !ctx.may_dial_admin(authority).await.ok()?
                {
                    return None;
                }
                let state = ctx.state.lock().await;
                ctx.announce_devices(&state, authority, stream.as_ref()).await.ok()?;
                drop(state);
                stream.send(request).await.ok()?;
                let bytes = stream.next_frame().await.ok()??;
                if !ctx.budget_frame(authority, &bytes).await {
                    return None;
                }
                match frame::decode_wire(&bytes).ok()? {
                    frame::WireMessage::Admin(Some(AdminMessage::Reply {
                        result: AdminResult::Ok { value }, ..
                    })) => Some(value),
                    _ => None,
                }
            } => result,
        }
    }
}
