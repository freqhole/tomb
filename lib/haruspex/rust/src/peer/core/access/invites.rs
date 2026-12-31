//! inbound app invite requests: an invitee, possibly a stranger, inspects or
//! redeems an invite code at this authority. the code is never logged, echoed
//! or put in a finding.

use crate::{
    acl::{Resource, Role},
    devices::{admit_device_ops, derive_device_set, proves_op, DeviceOp, DeviceSet, DeviceStatus},
    identity::PeerKey,
    invite::{AppInviteAnswer, AppInviteStatus},
    peer::{PeerCore, Stream},
    protocol::{codec::MAX_FRIEND_AUTHORITY, CoreMessage, FriendzMessage, InviteOp},
    social::{ContactProfile, Reachability, UnixMillis, REQUEST_PROFILE_KEY},
};
use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use super::super::{devices::AppDeviceIdentity, frame, Context, PeerError};

/// failed answers per caller identity, and across all callers, per clock minute.
pub(in crate::peer::core) const INVITE_FAILURES_PER_CALLER: usize = 5;
const INVITE_FAILURES_TOTAL: usize = 100;
const MAX_REQUEST_ID: usize = 64;
const MAX_RESOURCE_ID: usize = 256;

fn app_device_active(set: &DeviceSet, device: &PeerKey) -> bool {
    // the sqlite identity lookup also resolves its anchor as a device.
    // do not put an inactive anchor into that registry as a live key.
    !set.retired
        && [&set.identity, device].into_iter().all(|key| {
            set.devices
                .iter()
                .any(|entry| &entry.key == key && entry.status == DeviceStatus::Active)
        })
}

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
    /// check blocks before taking the device-directory gate. the identity in
    /// carried proof is only a candidate until the signed history is verified.
    pub(super) async fn app_request_identity(
        &self,
        from: &PeerKey,
        is_friend: bool,
        device: &PeerKey,
        proof: Option<&[DeviceOp]>,
    ) -> Result<Option<PeerKey>, PeerError> {
        if !self.app_peer_allowed(device).await? {
            return Ok(None);
        }
        let identity = if let Some(ops) = proof {
            let Some(first) = ops.first() else {
                return Ok(None);
            };
            let identity = &first.statement.identity;
            if is_friend && from != identity {
                return Ok(None);
            }
            Some(identity.clone())
        } else {
            match self.app_device_identity(device, None).await? {
                AppDeviceIdentity::Active(identity) if !is_friend || &identity == from => {
                    Some(identity)
                }
                AppDeviceIdentity::Unproven if is_friend && from == device => Some(device.clone()),
                _ => None,
            }
        };
        let Some(identity) = identity else {
            return Ok(None);
        };
        Ok(
            (identity != *self.key() && self.app_peer_allowed(&identity).await?)
                .then_some(identity),
        )
    }

    /// replay against held revocations, accepting only a proved live transport
    /// device. the caller holds the directory gate through the admission write.
    pub(super) async fn verified_app_request(
        &self,
        identity: &PeerKey,
        device: &PeerKey,
        is_friend: bool,
        proof: Option<&[DeviceOp]>,
    ) -> Result<Option<Vec<DeviceOp>>, PeerError> {
        let Some(ops) = proof else {
            let bound = match self.app_device_identity(device, None).await? {
                AppDeviceIdentity::Active(resolved) => &resolved == identity,
                AppDeviceIdentity::Unproven => is_friend && device == identity,
                AppDeviceIdentity::Refused => false,
            };
            if !bound {
                return Ok(None);
            }
            let active = match self.device_set(identity).await? {
                Some(set) => app_device_active(&set, device),
                None => is_friend && identity == device,
            };
            return Ok(active.then(Vec::new));
        };
        let Some(options) = &self.options.devices else {
            return Ok(None);
        };
        if ops.iter().any(|op| !proves_op(identity, op)) {
            return Ok(None);
        }
        let stored = options.ops.list(identity).await?;
        let mut held = self.held_authority(identity).await?;
        if !held.is_empty() {
            let set = derive_device_set(identity, &held)?;
            if set.retired
                || set
                    .devices
                    .iter()
                    .any(|entry| &entry.key == device && entry.status == DeviceStatus::Removed)
            {
                return Ok(None);
            }
        }
        held.extend_from_slice(ops);
        let Ok(set) = derive_device_set(identity, &held) else {
            return Ok(None);
        };
        if !app_device_active(&set, device)
            || !matches!(
                self.app_device_identity(device, Some(&set)).await?,
                AppDeviceIdentity::Active(ref resolved) if resolved == identity
            )
            || ops
                .iter()
                .any(|op| set.rejected.iter().any(|entry| entry.id == op.id))
        {
            return Ok(None);
        }
        held.retain(|op| {
            !stored.iter().any(|entry| entry.id == op.id)
                && !set.rejected.iter().any(|entry| entry.id == op.id)
        });
        let admission = admit_device_ops(identity, &stored, &held, &options.limits)?;
        Ok((admission.invalid.is_empty() && admission.refused.is_empty()).then_some(held))
    }

    pub(super) async fn app_request_proof(&self) -> Result<Option<Vec<DeviceOp>>, PeerError> {
        let ops = self.own_device_history().await?;
        Ok((!ops.is_empty() && ops.len() <= MAX_FRIEND_AUTHORITY).then_some(ops))
    }

    pub(in crate::peer::core) async fn keep_app_request_proof(
        &self,
        identity: &PeerKey,
        proof: &[DeviceOp],
    ) -> Result<(), PeerError> {
        if proof.is_empty() {
            return Ok(());
        }
        let Some(options) = &self.options.devices else {
            return Err(PeerError::Invalid("device history is unavailable"));
        };
        let result = options.ops.add(identity, proof, &options.limits).await?;
        if !result.invalid.is_empty() || !result.refused.is_empty() {
            return Err(PeerError::Invalid(
                "app requester device history was refused",
            ));
        }
        Ok(())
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
                let _close = super::CloseStream(stream.as_ref());
                if op == InviteOp::Redeem {
                    let state = self.state.lock().await;
                    self.announce_devices(&state, &input.authority, stream.as_ref()).await?;
                }
                stream.send(frame::encode(&FriendzMessage::Core(CoreMessage::InviteRequest {
                    v: 1, request_id: request_id.clone(), op,
                    resource_id: input.resource.clone(), code: input.code.clone(),
                    authority: if op == InviteOp::Redeem { self.app_request_proof().await? } else { None },
                    ext: if op == InviteOp::Redeem { self.request_profile(&input.authority).await? } else { None },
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
        device: &PeerKey,
        message: CoreMessage,
        stream: &dyn Stream,
    ) -> Result<bool, PeerError> {
        let CoreMessage::InviteRequest {
            v: 1,
            request_id,
            op,
            resource_id,
            code,
            authority,
            ext,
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
            .answer_invite(
                from,
                is_friend,
                device,
                op,
                &resource_id,
                &code,
                authority.as_deref(),
                ext.as_ref()
                    .and_then(|ext| ext.get_raw(REQUEST_PROFILE_KEY)),
            )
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

    #[allow(clippy::too_many_arguments)]
    async fn answer_invite(
        &self,
        from: &PeerKey,
        is_friend: bool,
        device: &PeerKey,
        op: InviteOp,
        resource_id: &str,
        code: &str,
        proof: Option<&[DeviceOp]>,
        profile: Option<&serde_json::Value>,
    ) -> Result<AppInviteAnswer, PeerError> {
        let Some(host) = self.options.resource_host.as_deref() else {
            return Ok(AppInviteAnswer::unavailable());
        };
        if op == InviteOp::Inspect && (proof.is_some() || profile.is_some()) {
            return Ok(AppInviteAnswer::unavailable());
        }
        let _knocks = if op == InviteOp::Redeem {
            Some(self.knock_lock.lock().await)
        } else {
            None
        };
        let Some(identity) = self
            .app_request_identity(from, is_friend, device, proof)
            .await?
        else {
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
                let _directory = self.directory.gate.lock().await;
                let Some(verified) = self
                    .verified_app_request(&identity, device, is_friend, proof)
                    .await?
                else {
                    return Ok(AppInviteAnswer::unavailable());
                };
                let profile = profile.and_then(ContactProfile::from_request);
                let answer = host
                    .redeem_invite_with_profile(
                        &resource,
                        code,
                        &identity,
                        (proof.is_some() || device != &identity).then_some(device),
                        profile.as_ref(),
                        now,
                    )
                    .await?;
                if answer.status == AppInviteStatus::Joined {
                    self.keep_app_request_proof(&identity, &verified).await?;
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
