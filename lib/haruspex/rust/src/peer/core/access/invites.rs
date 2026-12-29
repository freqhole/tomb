//! inbound app invite requests: an invitee, possibly a stranger, inspects or
//! redeems an invite code at this authority. the code is never logged, echoed
//! or put in a finding.

use crate::{
    acl::Resource,
    identity::PeerKey,
    invite::{AppInviteAnswer, AppInviteStatus},
    peer::Stream,
    protocol::{CoreMessage, FriendzMessage, InviteOp},
};

use super::super::{frame, Context, PeerError};

/// failed answers per caller identity, and across all callers, per clock minute.
pub(in crate::peer::core) const INVITE_FAILURES_PER_CALLER: usize = 5;
const INVITE_FAILURES_TOTAL: usize = 100;
const MAX_REQUEST_ID: usize = 64;
const MAX_RESOURCE_ID: usize = 256;

impl Context {
    /// called only for the device authenticated by the direct transport;
    /// `from` is the friend identity when `is_friend`, else the device.
    pub(in crate::peer::core) async fn receive_invite(
        &self,
        from: &PeerKey,
        is_friend: bool,
        message: CoreMessage,
        stream: &dyn Stream,
    ) -> Result<bool, PeerError> {
        let CoreMessage::InviteRequest {
            v: 1,
            request_id,
            op,
            resource_id,
            code,
        } = message
        else {
            return Ok(false);
        };
        if request_id.len() > MAX_REQUEST_ID
            || resource_id.is_empty()
            || resource_id.chars().count() > MAX_RESOURCE_ID
        {
            return Ok(false);
        }
        let answer = self
            .answer_invite(from, is_friend, op, &resource_id, &code)
            .await?;
        let reply = CoreMessage::InviteReply {
            v: 1,
            request_id,
            status: answer.status,
            role: answer.role,
            resource_id,
            expires_at: answer.expires_at,
            bound: answer.bound,
        };
        stream
            .send(frame::encode(&FriendzMessage::Core(reply))?)
            .await?;
        Ok(true)
    }

    async fn answer_invite(
        &self,
        from: &PeerKey,
        is_friend: bool,
        op: InviteOp,
        resource_id: &str,
        code: &str,
    ) -> Result<AppInviteAnswer, PeerError> {
        let Some(host) = self.options.resource_host.as_deref() else {
            return Ok(AppInviteAnswer::unavailable());
        };
        if from == self.key() {
            return Ok(AppInviteAnswer::unavailable());
        }
        let identity = if is_friend {
            from.clone()
        } else {
            match self.registered_identity_for_device(from).await? {
                Some(identity) => identity,
                None => return Ok(AppInviteAnswer::unavailable()),
            }
        };
        let now_ms = self.options.clock.now().get();
        if !self.invite_failures.lock().unwrap().has_room(
            &identity,
            now_ms,
            INVITE_FAILURES_PER_CALLER,
            INVITE_FAILURES_TOTAL,
        ) {
            return Ok(AppInviteAnswer::unavailable());
        }
        let resource = Resource::app(resource_id);
        let now = now_ms / 1000;
        let answer = match op {
            InviteOp::Inspect => host.inspect_invite(&resource, code, &identity, now).await?,
            InviteOp::Redeem => {
                let _knocks = self.knock_lock.lock().await;
                host.redeem_invite(&resource, code, &identity, now).await?
            }
        };
        if !matches!(
            answer.status,
            AppInviteStatus::Available | AppInviteStatus::Joined
        ) {
            self.invite_failures.lock().unwrap().allow_with_limits(
                &identity,
                now_ms,
                usize::MAX,
                usize::MAX,
            );
        }
        Ok(answer)
    }
}
