use crate::{
    identity::PeerKey,
    protocol::CoreMessage,
    social::{
        statement_bytes, FriendOutcome, FriendOutcomeProfile, FriendRequestOutcomeEvent,
        IncomingFriendRequest, Introduction, RelayEvent, RelayOriginBinding, RequestId,
        RequestSource, UnixMillis,
    },
};

use super::{PeerError, PeerSigner};

#[cfg(any(test, feature = "test-utils"))]
pub(crate) fn sign_outbound(
    signer: &dyn PeerSigner,
    to: &PeerKey,
    message: &mut CoreMessage,
    now: UnixMillis,
) -> Result<Option<RelayOriginBinding>, PeerError> {
    sign_for(signer, signer.key(), to, message, now)
}

pub(crate) fn sign_for(
    signer: &dyn PeerSigner,
    author: &PeerKey,
    to: &PeerKey,
    message: &mut CoreMessage,
    now: UnixMillis,
) -> Result<Option<RelayOriginBinding>, PeerError> {
    if let CoreMessage::FriendRemove { removed_at, .. } = message {
        let bytes = crate::social::removal_statement_bytes(author, to, *removed_at)?;
        message.set_friend_signature(crate::protocol::codec::FriendSignature::new(
            signer.sign(&bytes)?,
            (signer.key() != author).then(|| signer.key().clone()),
        ));
        return Ok(None);
    }
    let Some(event) = event(author, message, now)? else {
        return Ok(None);
    };
    let binding = RelayOriginBinding::new(author.clone(), to.clone(), event);
    message.set_friend_signature(crate::protocol::codec::FriendSignature::new(
        signer.sign(&statement_bytes(&binding)?)?,
        (signer.key() != author).then(|| signer.key().clone()),
    ));
    Ok(Some(binding))
}

pub(super) fn claimed_author(message: &CoreMessage) -> Option<&str> {
    match message {
        CoreMessage::FriendRequest { from_node_id, .. }
        | CoreMessage::FriendAccept { from_node_id, .. }
        | CoreMessage::FriendReject { from_node_id, .. }
        | CoreMessage::FriendRemove { from_node_id, .. } => Some(from_node_id),
        _ => None,
    }
}

pub(super) fn evidence(message: &CoreMessage) -> Result<Vec<u8>, serde_json::Error> {
    let Some(signature) = message.friend_signature() else {
        return Ok(Vec::new());
    };
    let authority = message.friend_authority();
    if authority.is_empty() {
        return serde_json::to_vec(signature);
    }
    serde_json::to_vec(&std::collections::BTreeMap::from([
        ("signature", serde_json::to_value(signature)?),
        ("authority", serde_json::to_value(authority)?),
    ]))
}

pub(super) fn event(
    from: &PeerKey,
    message: &CoreMessage,
    now: UnixMillis,
) -> Result<Option<RelayEvent>, PeerError> {
    let millis = |at: Option<i64>| {
        at.map(UnixMillis::new)
            .transpose()
            .map_err(PeerError::Invalid)
    };
    let request_id = |id: &Option<String>| {
        RequestId::new(id.as_deref().unwrap_or_default()).map_err(PeerError::Invalid)
    };
    let (id, resolved_at, deadline, profile) = match message {
        CoreMessage::FriendRequest {
            request_id: id,
            from_username,
            bio,
            avatar_data_url,
            accent_color,
            message,
            sent_at,
            expires_at,
            ..
        } => {
            return Ok(Some(RelayEvent::Request(IncomingFriendRequest {
                request_id: request_id(id)?,
                from: from.clone(),
                introduction: Introduction {
                    name: from_username.clone(),
                    bio: bio.clone(),
                    avatar: avatar_data_url.clone(),
                    accent: *accent_color,
                    message: message.clone(),
                    via: None,
                    vouched_by: None,
                },
                sent_at: millis(*sent_at)?,
                expires_at: millis(*expires_at)?,
                relayed_by: None,
                source: RequestSource::Direct,
            })))
        }
        CoreMessage::FriendAccept {
            request_id,
            resolved_at,
            request_deadline,
            from_username,
            bio,
            accent_color,
            ..
        } => (
            request_id,
            resolved_at,
            request_deadline,
            Some(FriendOutcomeProfile {
                name: from_username.clone(),
                bio: bio.clone(),
                accent: *accent_color,
            }),
        ),
        CoreMessage::FriendReject {
            request_id,
            resolved_at,
            request_deadline,
            ..
        } => (request_id, resolved_at, request_deadline, None),
        _ => return Ok(None),
    };
    Ok(Some(RelayEvent::Outcome(FriendRequestOutcomeEvent {
        request_id: request_id(id)?,
        from: from.clone(),
        resolved_by: from.clone(),
        outcome: if profile.is_some() {
            FriendOutcome::Accepted
        } else {
            FriendOutcome::Rejected
        },
        resolved_at: millis(*resolved_at)?.unwrap_or(now),
        request_deadline: millis(*deadline)?,
        profile,
    })))
}
