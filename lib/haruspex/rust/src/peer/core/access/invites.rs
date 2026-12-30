//! inbound app invite requests: an invitee, possibly a stranger, inspects or
//! redeems an invite code at this authority. the code is never logged, echoed
//! or put in a finding.

use crate::{
    acl::{Resource, Role},
    identity::PeerKey,
    invite::{AppInviteAnswer, AppInviteStatus},
    peer::{PeerCore, Stream},
    protocol::{CoreMessage, FriendzMessage, InviteOp},
    social::{Reachability, UnixMillis},
};
use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use super::super::{frame, Context, PeerError};

/// failed answers per caller identity, and across all callers, per clock minute.
pub(in crate::peer::core) const INVITE_FAILURES_PER_CALLER: usize = 5;
const INVITE_FAILURES_TOTAL: usize = 100;
const MAX_REQUEST_ID: usize = 64;
const MAX_RESOURCE_ID: usize = 256;

/// decoded invite coordinates only. relay holding belongs to JOIN-OUTBOX.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct InviteInput {
    pub authority: PeerKey,
    pub resource: String,
    pub code: String,
}

impl zod_gen::ZodSchema for InviteInput {
    fn zod_schema() -> String {
        zod_gen::zod_object(&[
            (
                "authority",
                <PeerKey as zod_gen::ZodSchema>::zod_schema().as_str(),
            ),
            ("resource", "z.string().min(1).max(256)"),
            (
                "code",
                "z.string().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/)",
            ),
        ]) + ".strict()"
    }
}

impl InviteInput {
    pub fn new(authority: PeerKey, resource: String, code: String) -> Self {
        Self {
            authority,
            resource,
            code,
        }
    }

    fn valid(&self) -> bool {
        !self.resource.is_empty()
            && self.resource.chars().count() <= MAX_RESOURCE_ID
            && (16..=128).contains(&self.code.len())
            && self
                .code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    }
}

impl std::fmt::Debug for InviteInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InviteInput")
            .field("authority", &self.authority)
            .field("resource", &self.resource)
            .field("code", &"[redacted]")
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[serde(tag = "status")]
#[non_exhaustive]
pub enum InviteResult {
    #[serde(rename = "available")]
    Available {
        role: Role,
        #[serde(rename = "expiresAt")]
        expires_at: Option<i64>,
        bound: bool,
    },
    #[serde(rename = "joined")]
    Joined { role: Role },
    #[serde(rename = "expired")]
    Expired,
    #[serde(rename = "used_up")]
    UsedUp,
    #[serde(rename = "revoked")]
    Revoked,
    #[serde(rename = "unavailable")]
    Unavailable,
    #[serde(rename = "unreachable")]
    Unreachable,
}

pub struct PeerInvites<'a>(&'a PeerCore);

struct CloseStream<'a>(&'a dyn Stream);

impl Drop for CloseStream<'_> {
    fn drop(&mut self) {
        self.0.close();
    }
}

impl PeerCore {
    pub fn invites(&self) -> PeerInvites<'_> {
        PeerInvites(self)
    }
}

impl PeerInvites<'_> {
    pub async fn inspect(&self, input: InviteInput) -> Result<InviteResult, PeerError> {
        self.0
            .inner
            .exchange_invite(&input, InviteOp::Inspect)
            .await
    }

    pub async fn redeem(&self, input: InviteInput) -> Result<InviteResult, PeerError> {
        let answer = self
            .0
            .inner
            .exchange_invite(&input, InviteOp::Redeem)
            .await?;
        if matches!(answer, InviteResult::Joined { .. }) {
            self.0
                .inner
                .accept_app_access(&input.resource, &input.authority)
                .await?;
        }
        Ok(answer)
    }
}

impl Context {
    /// use verified device history for app admission, never the identity claimed by a request.
    pub(super) async fn app_request_identity(
        &self,
        from: &PeerKey,
        is_friend: bool,
    ) -> Result<Option<PeerKey>, PeerError> {
        let identity = if is_friend {
            Some(from.clone())
        } else {
            self.registered_identity_for_device(from).await?
        };
        let Some(identity) = identity else {
            return Ok(None);
        };
        Ok(
            (identity != *self.key() && self.app_peer_allowed(&identity).await?)
                .then_some(identity),
        )
    }

    async fn exchange_invite(
        &self,
        input: &InviteInput,
        op: InviteOp,
    ) -> Result<InviteResult, PeerError> {
        if !input.valid() || &input.authority == self.key() {
            return Err(PeerError::Invalid("invalid invite request"));
        }
        if matches!(self.state.lock().await.reachability, Reachability::Nobody)
            || !self
                .active_devices(self.key())
                .await?
                .contains(self.options.signer.key())
        {
            return Ok(InviteResult::Unreachable);
        }
        // JOIN-OUTBOX: unreachable is a direct-only result; nothing is queued or persisted.
        let (expired, timeout) = tokio::sync::oneshot::channel();
        let at =
            UnixMillis::new(self.options.clock.now().get() + 5_000).map_err(PeerError::Invalid)?;
        let _cancel = self
            .options
            .clock
            .schedule(
                at,
                Box::new(move || {
                    let _ = expired.send(());
                }),
            )
            .on_drop();
        let request_id = self.options.ids.next("invite");
        let result = tokio::select! {
            result = async {
                let stream = match self.dial_identity(&input.authority).await {
                    Ok(stream) => stream,
                    Err(PeerError::Dial(_)) => return Ok(InviteResult::Unreachable),
                    Err(error) => {
                        if self.active_devices(&input.authority).await?.is_empty() {
                            return Ok(InviteResult::Unreachable);
                        }
                        return Err(error);
                    }
                };
                let _close = CloseStream(stream.as_ref());
                {
                    let state = self.state.lock().await;
                    self.announce_devices(&state, &input.authority, stream.as_ref()).await?;
                }
                stream.send(frame::encode(&FriendzMessage::Core(CoreMessage::InviteRequest {
                    v: 1, request_id: request_id.clone(), op,
                    resource_id: input.resource.clone(), code: input.code.clone(),
                }))?).await?;
                while let Some(bytes) = stream.next_frame().await? {
                    if !self.budget_frame(&input.authority, &bytes).await {
                        break;
                    }
                    let Ok(frame::WireMessage::Core(reply)) = frame::decode_wire(&bytes) else { continue };
                    if let CoreMessage::InviteReply {
                        v: 1, request_id: id, resource_id, status, role, expires_at, bound,
                    } = *reply {
                        if id != request_id || resource_id != input.resource { continue; }
                        return Ok(match status {
                            AppInviteStatus::Available => match role.filter(|role| role.is_assignable() && !role.is_admin()) {
                                Some(role) => InviteResult::Available { role, expires_at, bound },
                                None => return Err(PeerError::Invalid("invalid invite reply")),
                            },
                            AppInviteStatus::Joined => match role.filter(Role::is_assignable) {
                                Some(role) => InviteResult::Joined { role },
                                None => return Err(PeerError::Invalid("invalid invite reply")),
                            },
                            AppInviteStatus::Expired => InviteResult::Expired,
                            AppInviteStatus::UsedUp => InviteResult::UsedUp,
                            AppInviteStatus::Revoked => InviteResult::Revoked,
                            AppInviteStatus::Unavailable => InviteResult::Unavailable,
                        });
                    }
                }
                Ok(InviteResult::Unreachable)
            } => result,
            _ = timeout => Ok(InviteResult::Unreachable),
        };
        match result {
            Err(PeerError::Io(_)) => Ok(InviteResult::Unreachable),
            other => other,
        }
    }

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
        let Some(identity) = self.app_request_identity(from, is_friend).await? else {
            return Ok(AppInviteAnswer::unavailable());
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
                let answer = host.redeem_invite(&resource, code, &identity, now).await?;
                if answer.status == AppInviteStatus::Joined {
                    self.changed();
                }
                answer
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
