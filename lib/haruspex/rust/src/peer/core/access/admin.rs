//! one direct admin exchange for an explicit shell route; authorization stays on the host.

use serde_json::Value;

use crate::{
    identity::PeerKey,
    protocol::kinds::admin::{self, AdminMessage, AdminResult},
    social::{Reachability, UnixMillis},
};

use super::{
    super::{frame, PeerCore},
    CloseStream,
};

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
