use serde_json::{json, Value};

use crate::{
    friend::FriendStatus,
    identity::{verify_signature, PeerKey},
    peer::core::{frame, relay, Context, PeerError},
    protocol::{
        decode_with_registry, encode_with_registry, GroupMessage, RegisteredMessage,
        GROUPS_FEATURE, GROUPS_VERSION, GROUP_KINDS,
    },
    record::canonical_json,
    social::Reachability,
};

use super::GroupError;

pub(super) async fn send(ctx: &Context, to: &PeerKey, mut body: Value) -> Result<(), GroupError> {
    let snapshot = ctx.read(ctx.scope([to])).await.map_err(failed)?;
    let friend = snapshot.edges.iter().any(|edge| {
        edge.deleted_at.is_none()
            && edge.peer_key.as_ref() == Some(to)
            && matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
    });
    if !friend {
        return Err(GroupError::not_a_friend());
    }
    if matches!(ctx.state.lock().await.reachability, Reachability::Nobody) {
        return Err(GroupError::unreachable());
    }

    let signed = json!(["haruspex:groups", ctx.options.signer.key(), to, body,]);
    let bytes = canonical_json(&signed).map_err(|error| GroupError::failed(error.to_string()))?;
    let signature = ctx.options.signer.sign(bytes.as_bytes()).map_err(failed)?;
    body.as_object_mut()
        .ok_or_else(|| GroupError::failed("group message body must be an object"))?
        .insert(
            "signature".to_owned(),
            serde_json::to_value(signature)
                .map_err(|error| GroupError::failed(error.to_string()))?,
        );
    let registered = decode_with_registry(body, GROUP_KINDS)
        .map_err(|error| GroupError::failed(error.to_string()))?;
    let RegisteredMessage::Registered(message) = registered else {
        return Err(GroupError::failed(
            "group message did not match its registry",
        ));
    };
    let encoded = encode_with_registry(&RegisteredMessage::Registered(message), GROUP_KINDS)
        .map_err(|error| GroupError::failed(error.to_string()))?;
    let encoded = frame::encode(&encoded).map_err(failed)?;
    let mut unsupported = false;
    for device in ctx.active_devices(to).await.map_err(failed)? {
        let Ok(stream) = ctx.options.transport.dial(&device).await else {
            continue;
        };
        let result = async {
            let hello = crate::protocol::CoreMessage::Hello {
                v: 1,
                node_id: ctx
                    .key()
                    .canonical_text()
                    .map_err(|_| PeerError::Invalid("invalid local key"))?,
                username: None,
                avatar_blob_id: None,
                capabilities: relay::local_capabilities(ctx),
            };
            stream.send(frame::encode(&hello)?).await?;
            while let Some(reply) = stream.next_frame().await? {
                let frame::WireMessage::Core(message) = frame::decode_wire(&reply)? else {
                    continue;
                };
                let crate::protocol::CoreMessage::HelloOk { capabilities, .. } = *message else {
                    continue;
                };
                ctx.observe_version(to, &capabilities);
                if ctx
                    .refuses_version(to, "haruspex:group-invite", stream.as_ref(), false)
                    .await
                    || capabilities.features.get(GROUPS_FEATURE) != Some(&GROUPS_VERSION)
                {
                    return Ok::<bool, PeerError>(false);
                }
                stream.send(encoded.clone()).await?;
                return Ok(true);
            }
            Ok(false)
        }
        .await;
        stream.close();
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
