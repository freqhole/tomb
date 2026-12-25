//! length-delimited json codec for friendz protocol messages.
//!
//! messages are framed with a 4-byte big-endian u32 length prefix followed
//! by a json-encoded utf-8 payload. generic over
//! `tokio::io::{AsyncRead, AsyncWrite}`, so it carries zero iroh types and
//! needs no feature gate: any transport (iroh streams, a tokio TCP socket,
//! an in-memory duplex pair used in tests) works unchanged.

use super::messages::FriendzMessage;
use super::{
    decode_with_registry, encode_with_registry, KindEntry, RegisteredKind, RegisteredMessage,
};

mod devices;
mod gossip;
mod resolve_sender;
pub(super) use devices::authority;
pub use devices::{
    DeviceOpsMessage, FriendSignature, DEVICE_OPS_FEATURE, DEVICE_OPS_KINDS, DEVICE_OPS_VERSION,
    MAX_DEVICE_OPS, MAX_DEVICE_OP_DEPS, MAX_FRIEND_AUTHORITY,
};
pub(crate) use gossip::decode_message_with_gossip;
pub use gossip::{encode_gossip_digest, write_gossip_digest, GossipDigestSidecar};
pub use resolve_sender::{resolve_sender, SenderResolution};

/// maximum message size: 16 MB (generous for json text).
const MAX_MESSAGE_SIZE: usize = 16 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum CodecError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("message too large: {size} bytes (max {max})")]
    MessageTooLarge { size: usize, max: usize },

    #[error("stream closed")]
    StreamClosed,
}

/// serialize a `FriendzMessage` to bytes with a 4-byte big-endian length
/// prefix.
pub fn encode_message(msg: &FriendzMessage) -> Result<Vec<u8>, CodecError> {
    let json = serde_json::to_vec(msg)?;
    frame_json(json)
}

fn frame_json(json: Vec<u8>) -> Result<Vec<u8>, CodecError> {
    if json.len() > MAX_MESSAGE_SIZE {
        return Err(CodecError::MessageTooLarge {
            size: json.len(),
            max: MAX_MESSAGE_SIZE,
        });
    }
    let len = json.len() as u32;
    let mut buf = Vec::with_capacity(4 + json.len());
    buf.extend_from_slice(&len.to_be_bytes());
    buf.extend_from_slice(&json);
    Ok(buf)
}

/// serialize a message using shipped and additional registered kinds.
pub fn encode_message_with_registry<M: RegisteredKind>(
    msg: &RegisteredMessage<M>,
    additional: &[KindEntry<M>],
) -> Result<Vec<u8>, CodecError> {
    frame_json(serde_json::to_vec(&encode_with_registry(msg, additional)?)?)
}

/// write a length-prefixed message using shipped and additional kinds.
pub async fn write_message_with_registry<W, M>(
    writer: &mut W,
    msg: &RegisteredMessage<M>,
    additional: &[KindEntry<M>],
) -> Result<(), CodecError>
where
    W: tokio::io::AsyncWrite + Unpin,
    M: RegisteredKind,
{
    use tokio::io::AsyncWriteExt;
    writer
        .write_all(&encode_message_with_registry(msg, additional)?)
        .await?;
    Ok(())
}

/// write a length-prefixed message to an `AsyncWrite`.
pub async fn write_message<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    msg: &FriendzMessage,
) -> Result<(), CodecError> {
    use tokio::io::AsyncWriteExt;

    let json = serde_json::to_vec(msg)?;
    if json.len() > MAX_MESSAGE_SIZE {
        return Err(CodecError::MessageTooLarge {
            size: json.len(),
            max: MAX_MESSAGE_SIZE,
        });
    }
    let len = json.len() as u32;
    writer.write_all(&len.to_be_bytes()).await?;
    writer.write_all(&json).await?;
    Ok(())
}

/// read a length-prefixed raw payload from an `AsyncRead`.
///
/// returns the raw bytes without deserializing - useful for logging or
/// inspecting a payload before attempting deserialization (e.g. the
/// dispatch loop's failed-parse warning).
pub async fn read_raw_payload<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
) -> Result<Vec<u8>, CodecError> {
    use tokio::io::AsyncReadExt;

    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
            return Err(CodecError::StreamClosed);
        }
        Err(e) => return Err(CodecError::Io(e)),
    }

    let len = u32::from_be_bytes(len_buf) as usize;
    if len > MAX_MESSAGE_SIZE {
        return Err(CodecError::MessageTooLarge {
            size: len,
            max: MAX_MESSAGE_SIZE,
        });
    }

    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).await?;
    Ok(buf)
}

/// read a length-prefixed message from an `AsyncRead`.
pub async fn read_message<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
) -> Result<FriendzMessage, CodecError> {
    let buf = read_raw_payload(reader).await?;
    let msg = serde_json::from_slice(&buf)?;
    Ok(msg)
}

/// read a length-prefixed message using shipped and additional kinds.
pub async fn read_message_with_registry<R, M>(
    reader: &mut R,
    additional: &[KindEntry<M>],
) -> Result<RegisteredMessage<M>, CodecError>
where
    R: tokio::io::AsyncRead + Unpin,
    M: RegisteredKind,
{
    let buf = read_raw_payload(reader).await?;
    let value = serde_json::from_slice(&buf)?;
    Ok(decode_with_registry(value, additional)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::messages::{CoreMessage, UnsupportedReason};
    use crate::record::{Ext, MAX_EXTRA_BYTES, MAX_EXTRA_DEPTH};
    use serde_json::{json, Value};

    fn profile_messages() -> Vec<Value> {
        vec![
            json!({"type": "profile-response", "username": "alice", "bio": "", "avatarDataUrl": ""}),
            json!({"type": "identity-update", "nodeId": "alice"}),
            json!({"type": "friend-request", "fromNodeId": "alice", "fromUsername": "alice"}),
            json!({"type": "friend-accept", "fromNodeId": "alice", "fromUsername": "alice"}),
            json!({"type": "knock-request", "knockId": "knock-1", "nodeId": "alice", "username": "alice", "message": "hello", "scope": {"kind": "resource", "resourceId": "doc-1"}}),
        ]
    }

    fn framed(value: &Value) -> Vec<u8> {
        let payload = serde_json::to_vec(value).unwrap();
        let mut frame = (payload.len() as u32).to_be_bytes().to_vec();
        frame.extend(payload);
        frame
    }

    fn set_ext(message: &mut FriendzMessage, ext: Option<Ext>) {
        match message {
            FriendzMessage::Core(CoreMessage::ProfileResponse { ext: field, .. })
            | FriendzMessage::Core(CoreMessage::IdentityUpdate { ext: field, .. })
            | FriendzMessage::Core(CoreMessage::FriendRequest { ext: field, .. })
            | FriendzMessage::Core(CoreMessage::FriendAccept { ext: field, .. })
            | FriendzMessage::Core(CoreMessage::KnockRequest { ext: field, .. }) => *field = ext,
            other => panic!("expected profile message, got {other:?}"),
        }
    }

    #[test]
    fn profile_ext_round_trips_and_null_or_missing_is_omitted() {
        for mut wire in profile_messages() {
            let absent: FriendzMessage = serde_json::from_value(wire.clone()).unwrap();
            assert!(serde_json::to_value(&absent).unwrap().get("ext").is_none());
            wire["ext"] = Value::Null;
            let null: FriendzMessage = serde_json::from_value(wire.clone()).unwrap();
            assert_eq!(null, absent);
            assert!(serde_json::to_value(&null).unwrap().get("ext").is_none());

            wire["ext"] = json!({"skein": {"items": [1, {"name": "x"}]}, "other": true});
            let message: FriendzMessage = serde_json::from_value(wire.clone()).unwrap();
            let bytes = encode_message(&message).unwrap();
            let result: Value = serde_json::from_slice(&bytes[4..]).unwrap();
            assert_eq!(result["ext"], wire["ext"]);
            assert_eq!(
                serde_json::from_slice::<FriendzMessage>(&bytes[4..]).unwrap(),
                message
            );

            wire["ext"] = json!({});
            let empty: FriendzMessage = serde_json::from_value(wire).unwrap();
            assert_eq!(serde_json::to_value(empty).unwrap()["ext"], json!({}));
        }
    }

    #[test]
    fn profile_ext_accepts_exact_byte_and_depth_bounds() {
        let mut deep = json!(0);
        for _ in 1..MAX_EXTRA_DEPTH {
            deep = json!([deep]);
        }
        for mut wire in profile_messages() {
            for ext in [
                json!({"pad": format!("{}é", "x".repeat(MAX_EXTRA_BYTES - 12))}),
                json!({"pad": deep.clone()}),
            ] {
                wire["ext"] = ext.clone();
                let message: FriendzMessage = serde_json::from_value(wire.clone()).unwrap();
                let encoded = encode_message(&message).unwrap();
                assert_eq!(
                    serde_json::from_slice::<Value>(&encoded[4..]).unwrap()["ext"],
                    ext
                );
            }
        }
    }

    #[test]
    fn profile_ext_preserves_safe_numbers_and_proto_namespace() {
        for mut wire in profile_messages() {
            wire["ext"] = serde_json::from_str(
                r#"{"large":9007199254740991,"negative":-9007199254740991,"finite":0.125,"__proto__":{"value":true}}"#,
            )
            .unwrap();
            let message: FriendzMessage = serde_json::from_value(wire.clone()).unwrap();
            let encoded = encode_message(&message).unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&encoded[4..]).unwrap()["ext"],
                wire["ext"]
            );
        }
    }

    #[tokio::test]
    async fn profile_ext_rejects_malformed_and_over_limit_input_and_output() {
        let mut deep = json!("x");
        for _ in 0..MAX_EXTRA_DEPTH {
            deep = json!([deep]);
        }
        let bad_values = vec![
            json!([]),
            json!("invalid"),
            json!(42),
            json!({"pad": "x".repeat(MAX_EXTRA_BYTES)}),
            json!({"deep": deep}),
            json!({"nested": [9007199254740992_u64]}),
            json!({"nested": [-9007199254740992_i64]}),
            json!({"nested": [1e30]}),
        ];
        for mut wire in profile_messages() {
            for bad in &bad_values {
                wire["ext"] = bad.clone();
                assert!(serde_json::from_value::<CoreMessage>(wire.clone()).is_err());
                assert!(serde_json::from_value::<FriendzMessage>(wire.clone()).is_err());
                let frame = framed(&wire);
                assert!(matches!(
                    read_message(&mut frame.as_slice()).await,
                    Err(CodecError::Json(_))
                ));
                wire["v"] = json!(2);
                let future: FriendzMessage = serde_json::from_value(wire.clone()).unwrap();
                assert!(matches!(
                    &future,
                    FriendzMessage::Unsupported(unsupported) if matches!(unsupported.reason, UnsupportedReason::Version { v: 2 })
                ));
                assert_eq!(serde_json::to_value(future).unwrap(), wire);
                wire.as_object_mut().unwrap().remove("v");
            }

            wire.as_object_mut().unwrap().remove("ext");
            let mut message: FriendzMessage = serde_json::from_value(wire.clone()).unwrap();
            let mut huge = Ext::new();
            huge.set("pad", json!("x".repeat(MAX_EXTRA_BYTES)));
            let mut too_deep = Ext::new();
            too_deep.set("deep", deep.clone());
            let dropped: Ext = serde_json::from_value(json!([])).unwrap();
            let mut unsafe_integer = Ext::new();
            unsafe_integer.set("nested", json!([9007199254740992_u64]));
            for ext in [huge, too_deep, dropped, unsafe_integer] {
                set_ext(&mut message, Some(ext));
                assert!(matches!(encode_message(&message), Err(CodecError::Json(_))));
                let (mut writer, _reader) = tokio::io::duplex(1);
                assert!(matches!(
                    write_message(&mut writer, &message).await,
                    Err(CodecError::Json(_))
                ));
            }

            wire["v"] = json!(2);
            assert!(matches!(
                serde_json::from_value::<FriendzMessage>(wire).unwrap(),
                FriendzMessage::Unsupported(unsupported) if matches!(unsupported.reason, UnsupportedReason::Version { v: 2 })
            ));
        }
    }

    fn make_heartbeat() -> FriendzMessage {
        FriendzMessage::Core(CoreMessage::Heartbeat {
            v: 1,
            node_id: "node-abc-123".to_string(),
            username: "testuser".to_string(),
            app_payload: None,
        })
    }

    #[test]
    fn encode_decode_round_trip() {
        let msg = make_heartbeat();
        let encoded = encode_message(&msg).expect("encode should succeed");

        let len = u32::from_be_bytes([encoded[0], encoded[1], encoded[2], encoded[3]]) as usize;
        assert_eq!(
            len,
            encoded.len() - 4,
            "length prefix should match payload size"
        );

        let payload = &encoded[4..];
        let decoded: FriendzMessage =
            serde_json::from_slice(payload).expect("json decode should succeed");
        assert_eq!(decoded, msg);
    }

    #[tokio::test]
    async fn write_read_round_trip() {
        let msg = make_heartbeat();
        let (mut client, mut server) = tokio::io::duplex(8192);

        write_message(&mut client, &msg)
            .await
            .expect("write should succeed");
        drop(client);

        let decoded = read_message(&mut server)
            .await
            .expect("read should succeed");
        assert_eq!(decoded, msg);
    }

    #[tokio::test]
    async fn read_stream_closed() {
        let mut reader = tokio::io::empty();
        let result = read_message(&mut reader).await;

        assert!(result.is_err(), "reading from a closed stream should fail");
        assert!(matches!(result.unwrap_err(), CodecError::StreamClosed));
    }

    #[tokio::test]
    async fn multiple_messages_in_order() {
        let messages = vec![
            FriendzMessage::Core(CoreMessage::ProfileRequest { v: 1 }),
            FriendzMessage::Core(CoreMessage::ProfileResponse {
                v: 1,
                username: "alice".to_string(),
                bio: "hello world".to_string(),
                avatar_data_url: "data:image/png;base64,abc".to_string(),
                accent_color: None,
                profile_doc_id: None,
                profile_updated_at: None,
                is_hub: None,
                ext: None,
                status: None,
            }),
            FriendzMessage::Core(CoreMessage::FriendRequest {
                v: 1,
                from_node_id: "node-xyz".to_string(),
                from_username: "bob".to_string(),
                bio: None,
                avatar_data_url: None,
                accent_color: None,
                is_hub: None,
                ext: None,
                request_id: None,
                sent_at: None,
                expires_at: None,
                message: None,
                apps: None,
                tickets: None,
                signature: None,
                authority: None,
            }),
        ];

        let (mut writer, mut reader) = tokio::io::duplex(8192);
        for msg in &messages {
            write_message(&mut writer, msg)
                .await
                .expect("write should succeed");
        }
        drop(writer);

        for expected in &messages {
            let decoded = read_message(&mut reader).await.expect("read message");
            assert_eq!(&decoded, expected);
        }

        let result = read_message(&mut reader).await;
        assert!(matches!(result, Err(CodecError::StreamClosed)));
    }

    #[test]
    fn message_too_large_is_rejected() {
        let huge_string = "x".repeat(MAX_MESSAGE_SIZE + 1);
        let msg = FriendzMessage::Core(CoreMessage::ProfileResponse {
            v: 1,
            username: huge_string,
            bio: String::new(),
            avatar_data_url: String::new(),
            accent_color: None,
            profile_doc_id: None,
            profile_updated_at: None,
            is_hub: None,
            ext: None,
            status: None,
        });

        let result = encode_message(&msg);
        assert!(result.is_err(), "encoding an oversized message should fail");
        match result.unwrap_err() {
            CodecError::MessageTooLarge { size, max } => {
                assert!(size > MAX_MESSAGE_SIZE);
                assert_eq!(max, MAX_MESSAGE_SIZE);
            }
            other => panic!("expected MessageTooLarge, got: {other}"),
        }
    }

    #[tokio::test]
    async fn deserialize_matches_js_wire_format() {
        let js_json = r#"{"type":"heartbeat","v":1,"nodeId":"abc123def456","username":"bob"}"#;
        let msg: FriendzMessage = serde_json::from_str(js_json).unwrap();
        match msg {
            FriendzMessage::Core(CoreMessage::Heartbeat {
                node_id, username, ..
            }) => {
                assert_eq!(node_id, "abc123def456");
                assert_eq!(username, "bob");
            }
            _ => panic!("expected Heartbeat"),
        }
    }
}
