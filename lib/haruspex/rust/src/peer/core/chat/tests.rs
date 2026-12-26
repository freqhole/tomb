use std::sync::Arc;

use crate::{
    identity::{Ed25519Signer, PeerKey},
    social::{MemorySocialStore, OrderedPage, SenderProfile, SocialLimitName},
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

use super::*;
use crate::peer::PeerOptions;

async fn seeded() -> (PeerCore, PeerKey) {
    let network = LoopbackNetwork::default();
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(local.key().clone()).unwrap());
    let thread = ThreadRecord {
        thread_id: "t1".into(),
        members: vec![local.key().clone(), friend.clone()],
        created_at: 1_000,
    };
    let messages: Vec<_> = (1..=3)
        .map(|n| StoredChatMessage::new(&format!("t1-{n}"), "t1", friend.clone(), n * 1_000, "hi"))
        .collect();
    write_chat_history(store.as_ref(), &thread, &messages)
        .await
        .unwrap();
    let options = PeerOptions::new(
        SenderProfile {
            name: "peer".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        store,
        Arc::new(network.transport_for(local.key().clone())),
        local,
        Arc::new(ManualClock::default()),
        Arc::new(SeqIds::new("test")),
    );
    (PeerCore::open(options).unwrap(), friend)
}

fn cursor(n: i64) -> ChatCursor {
    ChatCursor {
        at: n * 1_000,
        id: format!("t1-{n}"),
    }
}

#[tokio::test]
async fn send_checks_the_thread_and_text_before_answering_unavailable() {
    let (core, _) = seeded().await;
    let chat = core.chat();
    let code = |result: Result<String, ChatError>| result.unwrap_err().code;
    assert_eq!(
        code(chat.send("missing", "hi").await),
        ChatErrorCode::NotFound
    );
    assert_eq!(
        code(chat.send("t1", "  ").await),
        ChatErrorCode::InvalidText
    );
    let long = "x".repeat(4_001);
    let refused = chat.send("t1", &long).await.unwrap_err();
    let limit = refused.limit.unwrap();
    assert_eq!(
        (limit.limit, limit.max, limit.current),
        (SocialLimitName::ChatText, 4_000, 4_001)
    );
    assert_eq!(
        code(chat.send("t1", "hi").await),
        ChatErrorCode::Unavailable
    );
}

#[tokio::test]
async fn open_answers_unavailable_only_for_a_friend() {
    let (core, stranger) = seeded().await;
    let refused = core.chat().open(&stranger).await.unwrap_err();
    assert_eq!(refused.code, ChatErrorCode::NotAFriend);
}

#[tokio::test]
async fn the_read_marker_only_moves_forward() {
    let (core, _) = seeded().await;
    let chat = core.chat();
    let missing = chat.mark_read("missing", &cursor(1)).await.unwrap_err();
    assert_eq!(missing.code, ChatErrorCode::NotFound);
    chat.mark_read("t1", &cursor(2)).await.unwrap();
    chat.mark_read("t1", &cursor(1)).await.unwrap();
    let snapshot = core.snapshot().await.unwrap().chat;
    assert_eq!(snapshot.threads[0].read_up_to, Some(cursor(2)));
    assert_eq!(snapshot.unread_total, 1);
}

#[tokio::test]
async fn a_page_is_clamped_and_an_unknown_thread_is_empty() {
    let (core, _) = seeded().await;
    let chat = core.chat();
    let zero = OrderedPage::Before {
        cursor: None,
        limit: 0,
    };
    let page = chat.messages("t1", zero.clone()).await.unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.next, Some(cursor(3)));
    assert_eq!(
        chat.messages("missing", zero).await.unwrap(),
        ChatPage::default()
    );
}
