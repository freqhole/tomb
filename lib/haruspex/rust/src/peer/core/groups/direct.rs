use serde_json::{json, Value};

use crate::{
    friend::FriendStatus,
    identity::{verify_signature, PeerKey},
    peer::{
        core::{frame, relay, Context, PeerError},
        Stream,
    },
    protocol::{
        decode_with_registry, encode_with_registry, negotiate, GroupMessage, RegisteredMessage,
        GROUPS_FEATURE, GROUPS_VERSION, GROUP_KINDS,
    },
    record::canonical_json,
    social::Reachability,
};

use super::GroupError;

pub(super) async fn require_friend(ctx: &Context, to: &PeerKey) -> Result<(), GroupError> {
    let snapshot = ctx.read(ctx.scope([to])).await.map_err(failed)?;
    let friend = snapshot.edges.iter().any(|edge| {
        edge.deleted_at.is_none()
            && edge.peer_key.as_ref() == Some(to)
            && matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
    });
    if !friend {
        return Err(GroupError::not_a_friend());
    }
    Ok(())
}

pub(super) async fn send(ctx: &Context, to: &PeerKey, body: Value) -> Result<(), GroupError> {
    require_friend(ctx, to).await?;
    if matches!(ctx.state.lock().await.reachability, Reachability::Nobody) {
        return Err(GroupError::unreachable());
    }

    let local = relay::local_capabilities(ctx);
    let mut unsupported = false;
    for device in ctx.active_devices(to).await.map_err(failed)? {
        let Ok(stream) = ctx.options.transport.dial(&device).await else {
            continue;
        };
        let _close = CloseStream(stream.as_ref());
        let result = async {
            let node_id = ctx
                .key()
                .canonical_text()
                .map_err(|_| PeerError::Invalid("invalid local key"))?;
            let hello = |version| crate::protocol::CoreMessage::Hello {
                v: 1,
                node_id: node_id.clone(),
                username: None,
                avatar_blob_id: None,
                capabilities: local.clone().with_feature(GROUPS_FEATURE, version),
            };
            let mut offered = GROUPS_VERSION;
            stream.send(frame::encode(&hello(offered))?).await?;
            while let Some(reply) = stream.next_frame().await? {
                let frame::WireMessage::Core(message) = frame::decode_wire(&reply)? else {
                    continue;
                };
                let crate::protocol::CoreMessage::HelloOk { capabilities, .. } = *message else {
                    continue;
                };
                ctx.observe_version(to, &capabilities);
                let agreed = negotiate(Some(&local.features), Some(&capabilities.features));
                let Some(version) = agreed.supports(GROUPS_FEATURE).map(|v| v.min(offered)) else {
                    return Ok::<bool, PeerError>(false);
                };
                if ctx
                    .refuses_version(to, "haruspex:group-invite", stream.as_ref(), false)
                    .await
                {
                    return Ok(false);
                }
                // older Rust receivers require an exact feature match on the inbound hello.
                if version < offered {
                    offered = version;
                    stream.send(frame::encode(&hello(offered))?).await?;
                    continue;
                }
                stream
                    .send(signed_frame(ctx, to, body.clone(), version)?)
                    .await?;
                return Ok(true);
            }
            Ok(false)
        }
        .await;
        match result {
            Ok(true) => return Ok(()),
            Ok(false) => unsupported = true,
            Err(error) => {
                ctx.finding("group_send_failed", error);
            }
        }
    }
    if unsupported {
        Err(GroupError::unsupported())
    } else {
        Err(GroupError::unreachable())
    }
}

struct CloseStream<'a>(&'a dyn Stream);

impl Drop for CloseStream<'_> {
    fn drop(&mut self) {
        self.0.close();
    }
}

fn signed_frame(
    ctx: &Context,
    to: &PeerKey,
    mut body: Value,
    version: u32,
) -> Result<Vec<u8>, PeerError> {
    if version < 2 {
        for path in ["/card", "/notice/card"] {
            if let Some(card) = body.pointer_mut(path).and_then(Value::as_object_mut) {
                card.remove("avatar");
                card.remove("created_at");
            }
        }
    }
    let signed = json!(["haruspex:groups", ctx.options.signer.key(), to, body]);
    let signature = ctx
        .options
        .signer
        .sign(canonical_json(&signed)?.as_bytes())?;
    body.as_object_mut()
        .ok_or(PeerError::Invalid("group message body must be an object"))?
        .insert("signature".to_owned(), serde_json::to_value(signature)?);
    let registered = decode_with_registry(body, GROUP_KINDS)?;
    if !matches!(registered, RegisteredMessage::Registered(_)) {
        return Err(PeerError::Invalid(
            "group message did not match its registry",
        ));
    }
    Ok(frame::encode(&encode_with_registry(
        &registered,
        GROUP_KINDS,
    )?)?)
}

pub(super) fn verified_body<'a>(
    from_device: &PeerKey,
    to: &PeerKey,
    message: &'a GroupMessage,
) -> Option<&'a GroupMessage> {
    let (signature, mut body, kind) = match message {
        GroupMessage::Invite(frame) => {
            let mut body = serde_json::to_value(frame).ok()?;
            body.as_object_mut()?.remove("signature");
            (&frame.signature, body, "haruspex:group-invite")
        }
        GroupMessage::Reply(frame) => {
            let mut body = serde_json::to_value(frame).ok()?;
            body.as_object_mut()?.remove("signature");
            (&frame.signature, body, "haruspex:group-reply")
        }
        GroupMessage::Notice(frame) => {
            let mut body = serde_json::to_value(frame).ok()?;
            body.as_object_mut()?.remove("signature");
            (&frame.signature, body, "haruspex:group-notice")
        }
    };
    body.as_object_mut()?
        .insert("type".to_owned(), Value::String(kind.to_owned()));
    let bytes = canonical_json(&json!(["haruspex:groups", from_device, to, body,])).ok()?;
    verify_signature(from_device, bytes.as_bytes(), signature).then_some(message)
}

fn failed(error: impl std::fmt::Display) -> GroupError {
    GroupError::failed(error.to_string())
}
