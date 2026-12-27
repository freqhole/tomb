//! cast chat history: each chat a seeded identity is in becomes local history, and its read
//! marker is written as the synced `chat_read` record. mirrors the typescript world seed.

use serde::Deserialize;

use crate::{
    identity::{Ed25519Signer, PeerKey},
    peer::core::seed_support::{
        chat_id, pair_thread, write_chat_history, write_chat_read, ThreadRecord,
    },
    peer::{ChatCursor, ChatMessageStatus, StoredChatMessage},
    social::{SocialStore, UnixMillis},
};

use crate::peer::bootstrap::BootstrapError;

use super::{
    cast::{CastSeed, CastWorld},
    social::cast_peer,
};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CastChat {
    id: String,
    members: Vec<String>,
    messages: Vec<CastChatMessage>,
    read_up_to: std::collections::BTreeMap<String, usize>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct CastChatMessage {
    from: String,
    text: String,
    at: i64,
}

pub(crate) fn validate_cast_chats(world: &CastWorld) -> Result<(), BootstrapError> {
    for chat in &world.chats {
        let mut members = chat.members.clone();
        members.sort_unstable();
        members.dedup();
        let known = |name: &String| chat.members.contains(name);
        if members.len() != chat.members.len()
            || chat.messages.is_empty()
            || !chat
                .members
                .iter()
                .all(|name| world.people.contains_key(name))
            || !chat.messages.iter().all(|message| known(&message.from))
            || !chat
                .read_up_to
                .iter()
                .all(|(name, count)| known(name) && *count <= chat.messages.len())
        {
            return Err(BootstrapError::failed(format!(
                "invalid cast chat: {}",
                chat.id
            )));
        }
    }
    Ok(())
}

pub(crate) async fn seed_chats(
    seed: &CastSeed,
    store: &dyn SocialStore,
    device: &[u8; 32],
    now: UnixMillis,
) -> Result<(), BootstrapError> {
    let key = |name: &String| cast_peer(&seed.world.people[name]);
    let device = Ed25519Signer::from_seed(device);
    for chat in seed
        .world
        .chats
        .iter()
        .filter(|chat| chat.members.contains(&seed.name))
    {
        let members: Vec<_> = chat.members.iter().map(key).collect();
        let thread = ThreadRecord {
            thread_id: match members.as_slice() {
                [a, b] => pair_thread(a, b).map_err(BootstrapError::failed)?,
                _ => chat.id.clone(),
            },
            members,
            created_at: chat.messages[0].at,
        };
        let messages = chat
            .messages
            .iter()
            .enumerate()
            .map(|(index, message)| {
                let author = key(&message.from);
                let hash = blake3::hash(format!("{}-{}", chat.id, index + 1).as_bytes());
                let id = chat_id(&author, &hash.to_hex()[..32])?;
                let mut stored = StoredChatMessage::new(
                    &id,
                    &thread.thread_id,
                    author,
                    message.at,
                    &message.text,
                );
                if message.from == seed.name {
                    stored.status = Some(ChatMessageStatus::Delivered);
                }
                Ok(stored)
            })
            .collect::<Result<Vec<_>, crate::peer::PeerError>>()
            .map_err(BootstrapError::failed)?;
        write_chat_history(store, &thread, &messages)
            .await
            .map_err(BootstrapError::failed)?;
        let read = chat.read_up_to.get(&seed.name).copied().unwrap_or(0);
        if read == 0 {
            continue;
        }
        let up_to = ChatCursor {
            at: messages[read - 1].sent_at,
            id: messages[read - 1].id.clone(),
        };
        let mut tx = store.begin().await.map_err(BootstrapError::failed)?;
        let device_key: &PeerKey = device.key();
        match write_chat_read(tx.as_mut(), device_key, &thread.thread_id, &up_to, now).await {
            Ok(_) => tx.commit().await.map_err(BootstrapError::failed)?,
            Err(error) => {
                tx.rollback().await;
                return Err(BootstrapError::failed(error));
            }
        }
    }
    Ok(())
}
