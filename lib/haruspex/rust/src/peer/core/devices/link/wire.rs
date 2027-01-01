use crate::{
    devices::link::{LinkMessage, DEVICE_LINK_FEATURE, DEVICE_LINK_VERSION, LINK_KINDS},
    identity::PeerKey,
    peer::{PeerError, Stream},
    protocol::{
        decode_with_registry, encode_with_registry, BrowseCapability, Capabilities, CoreMessage,
        RegisteredMessage,
    },
};

pub(crate) fn agrees(capabilities: &Capabilities) -> bool {
    capabilities
        .features
        .get(DEVICE_LINK_FEATURE)
        .is_some_and(|&version| version > 0)
}

pub(crate) fn decode(frame: &[u8]) -> Result<RegisteredMessage<LinkMessage>, PeerError> {
    super::super::super::frame::check_size(frame)?;
    Ok(decode_with_registry(
        serde_json::from_slice(frame)?,
        LINK_KINDS,
    )?)
}

pub(crate) async fn hello(
    stream: &dyn Stream,
    key: &PeerKey,
    reply: bool,
) -> Result<(), PeerError> {
    let node_id = key
        .canonical_text()
        .map_err(|_| PeerError::Invalid("invalid link device key"))?;
    let capabilities = Capabilities::new(BrowseCapability::Knock)
        .with_feature(DEVICE_LINK_FEATURE, DEVICE_LINK_VERSION);
    let hello = if reply {
        CoreMessage::HelloOk {
            v: 1,
            node_id,
            username: None,
            avatar_blob_id: None,
            capabilities,
        }
    } else {
        CoreMessage::Hello {
            v: 1,
            node_id,
            username: None,
            avatar_blob_id: None,
            capabilities,
        }
    };
    stream.send(serde_json::to_vec(&hello)?).await?;
    Ok(())
}

pub(crate) async fn send(stream: &dyn Stream, message: LinkMessage) -> Result<(), PeerError> {
    let value = encode_with_registry(&RegisteredMessage::Registered(message), LINK_KINDS)?;
    stream
        .send(super::super::super::frame::encode(&value)?)
        .await?;
    Ok(())
}
