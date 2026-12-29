use std::sync::Arc;

use crate::{
    identity::{Ed25519Signer, PeerKey},
    social::{MemorySocialStore, OrderedPage, SenderProfile, SocialLimitName},
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

use super::*;
use crate::peer::PeerOptions;

fn permutations(
    events: &mut [serde_json::Value],
    start: usize,
    visit: &mut impl FnMut(&[serde_json::Value]),
) {
    if start == events.len() {
        visit(events);
        return;
    }
    for index in start..events.len() {
        events.swap(start, index);
        permutations(events, start + 1, visit);
        events.swap(start, index);
    }
}

#[test]
fn chat_id_vectors() {
    let vectors: serde_json::Value =
        serde_json::from_str(include_str!("../../../../fixtures/chat/ids.json")).unwrap();
    let key = |value: &serde_json::Value| PeerKey::parse(value.as_str().unwrap()).unwrap();
    for vector in vectors["ids"].as_array().unwrap() {
        assert_eq!(
            content::id(&key(&vector["sender"]), vector["nonce"].as_str().unwrap()).unwrap(),
            vector["id"]
        );
    }
    for vector in vectors["pairs"].as_array().unwrap() {
        assert_eq!(
            pair_thread(&key(&vector["a"]), &key(&vector["b"])).unwrap(),
            vector["pairThread"]
        );
    }
}

#[test]
fn chat_content_vectors() {
    use serde_json::{Value, json};

    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../../fixtures/chat/content.json")).unwrap();
    for case in cases {
        let mut body = case["body"].clone();
        if let Some(repeat) = case.get("repeat") {
            let field = body.pointer_mut(repeat["path"].as_str().unwrap()).unwrap();
            *field = json!(
                field
                    .as_str()
                    .unwrap()
                    .repeat(repeat["count"].as_u64().unwrap() as usize)
            );
        }
        let bytes = serde_json::to_vec(&body).unwrap();
        let actual = match content::parse(&bytes, 4_000) {
            content::Parsed::Dropped => json!("dropped"),
            content::Parsed::Unknown => json!("unknown"),
            content::Parsed::Known(content) => {
                let sender = PeerKey::parse(case["sender"].as_str().unwrap()).unwrap();
                let encoded = serde_json::to_value(&content).unwrap();
                assert!(encoded.get("additive").is_none());
                assert_eq!(encoded.get("ext"), body.get("ext"));
                json!({ "id": content::id(&sender, &content.nonce).unwrap(), "kind": encoded["kind"] })
            }
        };
        assert_eq!(actual, case["expect"], "{}", case["name"]);
    }
}

#[test]
fn chat_apply_reaction_permutations() {
    use serde_json::{Value, json};

    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../../fixtures/chat/apply.json")).unwrap();
    for case in cases
        .into_iter()
        .filter(|case| case["name"].as_str().unwrap().starts_with("react-"))
    {
        for copies in 1..=2 {
            let mut events = case["events"].as_array().unwrap().clone();
            if copies == 2 {
                events.extend_from_within(..);
            }
            permutations(&mut events, 0, &mut |events| {
                let mut registers: Vec<apply::ReactionRegister> =
                    serde_json::from_value(case["start"].clone()).unwrap();
                for event in events {
                    let sender = PeerKey::parse(event["sender"].as_str().unwrap()).unwrap();
                    let body = json!({
                        "v": 2, "kind": "react", "to": case["target"],
                        "nonce": event["nonce"], "at": event["at"],
                        "key": event["key"], "on": event["on"]
                    });
                    let content::Parsed::Known(content) =
                        content::parse(&serde_json::to_vec(&body).unwrap(), 4_000)
                    else {
                        panic!("invalid reaction fixture: {}", case["name"]);
                    };
                    apply::reaction(&mut registers, &sender, &content);
                }
                let mut actual = serde_json::to_value(&registers).unwrap();
                actual.as_array_mut().unwrap().sort_by(|a, b| {
                    (a["sender"].as_str(), a["key"].as_str())
                        .cmp(&(b["sender"].as_str(), b["key"].as_str()))
                });
                assert_eq!(actual, case["expect"]["registers"], "{}", case["name"]);
                assert_eq!(
                    json!(reaction::project(&registers).unwrap()),
                    case["expect"]["reactions"],
                    "{}",
                    case["name"]
                );
            });
        }
    }
}

#[tokio::test]
async fn chat_apply_reply_permutations() {
    use crate::social::SocialStore;
    use serde_json::Value;

    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../../fixtures/chat/apply.json")).unwrap();
    for case in cases
        .into_iter()
        .filter(|case| case["name"].as_str().unwrap().starts_with("reply-"))
    {
        for copies in 1..=2 {
            let mut events = case["events"].as_array().unwrap().clone();
            if copies == 2 {
                events.extend_from_within(..);
            }
            let mut orders = Vec::new();
            permutations(&mut events, 0, &mut |events| orders.push(events.to_vec()));
            for order in orders {
                let owner = Ed25519Signer::from_seed(&[1; 32]).key().clone();
                let store = MemorySocialStore::new(owner).unwrap();
                let mut tx = store.begin().await.unwrap();
                let now = UnixMillis::new(100).unwrap();
                for event in order {
                    let sender = PeerKey::parse(event["sender"].as_str().unwrap()).unwrap();
                    let content::Parsed::Known(content) =
                        content::parse(&serde_json::to_vec(&event["body"]).unwrap(), 4_000)
                    else {
                        panic!("invalid reply fixture: {}", case["name"]);
                    };
                    let id = content::id(&sender, &content.nonce).unwrap();
                    let message = apply::text("thread", &id, sender, &content, now).unwrap();
                    if records::put_record(
                        tx.as_mut(),
                        &records::ChatHistoryEntry {
                            message,
                            nonce: content.nonce.clone(),
                            edit: None,
                        },
                    )
                    .await
                    .unwrap()
                    {
                        if let content::Kind::Text { reply, .. } = &content.kind {
                            records::remember_quote(
                                tx.as_mut(),
                                "thread",
                                &id,
                                reply.as_ref(),
                                now,
                            )
                            .await
                            .unwrap();
                        }
                        records::resolve_replies(tx.as_mut(), "thread", &id, now)
                            .await
                            .unwrap();
                    }
                }
                let page = records::page_messages(
                    tx.as_mut(),
                    "thread",
                    &OrderedPage::Before {
                        cursor: None,
                        limit: 50,
                    },
                )
                .await
                .unwrap();
                let reply = page.iter().find(|message| message.text == "reply").unwrap();
                assert_eq!(
                    serde_json::to_value(&reply.reply).unwrap(),
                    case["expect"]["reply"],
                    "{}",
                    case["name"]
                );
                let target = case["expect"]["reply"]["to"].as_str().unwrap();
                let quotes = records::load_marks(tx.as_mut(), target)
                    .await
                    .unwrap()
                    .map(|(marks, _)| marks.quotes)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(key, quote)| (key.strip_prefix("thread/").unwrap().to_owned(), quote))
                    .collect::<std::collections::BTreeMap<_, _>>();
                assert_eq!(
                    serde_json::to_value(quotes).unwrap(),
                    case["expect"]["quotes"],
                    "{}",
                    case["name"]
                );
                tx.rollback().await;
            }
        }
    }
}

#[tokio::test]
async fn chat_apply_edit_delete_permutations() {
    use crate::social::{MemorySocialStore, SocialStore};
    use serde_json::Value;

    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../../fixtures/chat/apply.json")).unwrap();
    for case in cases.into_iter().filter(|case| {
        case["name"]
            .as_str()
            .is_some_and(|name| name.starts_with("edit-") || name.starts_with("delete-"))
    }) {
        for copies in 1..=2 {
            let mut events = case["events"].as_array().unwrap().clone();
            if copies == 2 {
                events.extend_from_within(..);
            }
            let mut orders = Vec::new();
            permutations(&mut events, 0, &mut |events| orders.push(events.to_vec()));
            for order in orders {
                let owner = Ed25519Signer::from_seed(&[2; 32]).key().clone();
                let store = MemorySocialStore::new(owner.clone()).unwrap();
                let mut tx = store.begin().await.unwrap();
                let thread = case["thread"].as_str().unwrap();
                let now = UnixMillis::new(1_000).unwrap();
                if let Some(start) = case["start"].as_object() {
                    let sender = PeerKey::parse(start["sender"].as_str().unwrap()).unwrap();
                    let content::Parsed::Known(content) =
                        content::parse(&serde_json::to_vec(&start["body"]).unwrap(), 4_000)
                    else {
                        panic!("invalid start content: {}", case["name"]);
                    };
                    let message_id = content::id(&sender, &content.nonce).unwrap();
                    let message = apply::text(thread, &message_id, sender, &content, now).unwrap();
                    records::put_record(
                        tx.as_mut(),
                        &records::ChatHistoryEntry {
                            message,
                            nonce: content.nonce,
                            edit: None,
                        },
                    )
                    .await
                    .unwrap();
                }
                for event in order {
                    let sender = PeerKey::parse(event["sender"].as_str().unwrap()).unwrap();
                    let event_thread = event["thread"].as_str().unwrap();
                    let parsed =
                        content::parse(&serde_json::to_vec(&event["body"]).unwrap(), 4_000);
                    let content = match parsed {
                        content::Parsed::Dropped => continue,
                        content::Parsed::Unknown => panic!("unknown content: {}", case["name"]),
                        content::Parsed::Known(content) => content,
                    };
                    let message_id = content::id(&sender, &content.nonce).unwrap();
                    if let content::Kind::Text { .. } = &content.kind {
                        let message =
                            apply::text(event_thread, &message_id, sender.clone(), &content, now)
                                .unwrap();
                        let mut record = records::ChatHistoryEntry {
                            message,
                            nonce: content.nonce.clone(),
                            edit: None,
                        };
                        let (waiting, _) =
                            backlog::take_mutations(tx.as_mut(), event_thread, &message_id, now)
                                .await
                                .unwrap();
                        for item in waiting {
                            receive::apply_mutation(
                                tx.as_mut(),
                                &mut record,
                                &item.scope.sender,
                                &item.content,
                                now,
                            )
                            .await
                            .unwrap();
                        }
                        if records::put_record(tx.as_mut(), &record).await.unwrap() {
                            records::resolve_replies(tx.as_mut(), event_thread, &message_id, now)
                                .await
                                .unwrap();
                        }
                    } else if let Some(target) = content.kind.target(&sender).unwrap() {
                        if let Some(mut record) =
                            records::find_record(tx.as_mut(), event_thread, &target)
                                .await
                                .unwrap()
                        {
                            let changed = receive::apply_mutation(
                                tx.as_mut(),
                                &mut record,
                                &sender,
                                &content,
                                now,
                            )
                            .await
                            .unwrap();
                            if changed
                                && matches!(
                                    &content.kind,
                                    content::Kind::Edit { .. } | content::Kind::Delete { .. }
                                )
                            {
                                records::replace_message(tx.as_mut(), &record)
                                    .await
                                    .unwrap();
                            }
                        } else {
                            backlog::keep_waiting(
                                tx.as_mut(),
                                &backlog::Waiting {
                                    scope: backlog::Scope {
                                        sender: sender.clone(),
                                        peer: owner.clone(),
                                        conversation: event_thread.to_owned(),
                                    },
                                    id: message_id,
                                    target,
                                    content,
                                },
                                now,
                            )
                            .await
                            .unwrap();
                        }
                    }
                }
                let page = records::page_messages(
                    tx.as_mut(),
                    thread,
                    &OrderedPage::Before {
                        cursor: None,
                        limit: 50,
                    },
                )
                .await
                .unwrap();
                let message = page.first().unwrap();
                assert_eq!(message.text, case["expect"]["text"], "{}", case["name"]);
                assert_eq!(
                    serde_json::to_value(&message.edited).unwrap(),
                    case["expect"]["edited"],
                    "{}",
                    case["name"]
                );
                assert_eq!(
                    serde_json::to_value(&message.deleted).unwrap(),
                    case["expect"]["deleted"],
                    "{}",
                    case["name"]
                );
                if message.deleted.is_some() {
                    let raw = tx
                        .page_ordered(
                            "chat_message",
                            thread,
                            &OrderedPage::Before {
                                cursor: None,
                                limit: 50,
                            },
                        )
                        .await
                        .unwrap();
                    let record = &raw[0].value;
                    assert_eq!(record["message"]["text"], "");
                    assert!(!record.to_string().contains("original"));
                    assert!(!record.to_string().contains("never persist me"));
                    assert!(message.reactions.is_empty());
                }
                tx.rollback().await;
            }
        }
    }
}

#[tokio::test]
async fn chat_resolve_replies_is_thread_scoped_and_includes_quoteless_replies() {
    use crate::social::SocialStore;

    let owner = Ed25519Signer::from_seed(&[1; 32]).key().clone();
    let store = MemorySocialStore::new(owner).unwrap();
    let mut tx = store.begin().await.unwrap();
    let now = UnixMillis::new(100).unwrap();
    let target = "7c190a4ce05ec275d0cb30efdeeff993";
    let quoted = content::Reply {
        to: target.into(),
        quote: Some("untrusted".into()),
    };
    let unquoted = content::Reply {
        to: target.into(),
        quote: None,
    };
    records::remember_quote(tx.as_mut(), "first", "one", Some(&quoted), now)
        .await
        .unwrap();
    records::remember_quote(tx.as_mut(), "first", "two", Some(&unquoted), now)
        .await
        .unwrap();
    records::remember_quote(tx.as_mut(), "other", "three", Some(&quoted), now)
        .await
        .unwrap();
    assert_eq!(
        records::resolve_replies(tx.as_mut(), "first", target, now)
            .await
            .unwrap(),
        ["one", "two"]
    );
    let (marks, _) = records::load_marks(tx.as_mut(), target)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(marks.quotes.len(), 1);
    assert_eq!(marks.quotes["other/three"], "untrusted");
    assert!(
        records::resolve_replies(tx.as_mut(), "first", target, now)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        records::resolve_replies(tx.as_mut(), "other", target, now)
            .await
            .unwrap(),
        ["three"]
    );
    tx.rollback().await;
}

#[test]
fn chat_apply_reaction_register_cap_is_per_sender() {
    let first = Ed25519Signer::from_seed(&[1; 32]).key().clone();
    let second = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let content = |key: String, at: i64, on: bool| {
        let body = serde_json::json!({
            "v": 2, "kind": "react", "to": "00000000000000000000000000000001",
            "nonce": "00000000000000000000000000000002", "at": at,
            "key": key, "on": on
        });
        let content::Parsed::Known(content) =
            content::parse(&serde_json::to_vec(&body).unwrap(), 4_000)
        else {
            panic!("invalid reaction");
        };
        content
    };
    let mut registers = Vec::new();
    for index in 0..content::CHAT_REGISTERS_PER_SENDER {
        assert!(apply::reaction(
            &mut registers,
            &first,
            &content(index.to_string(), 1, true)
        ));
    }
    assert!(!apply::reaction(
        &mut registers,
        &first,
        &content("extra".into(), 1, true)
    ));
    assert!(apply::reaction(
        &mut registers,
        &first,
        &content("0".into(), 2, false)
    ));
    assert!(apply::reaction(
        &mut registers,
        &second,
        &content("extra".into(), 1, true)
    ));
}

#[tokio::test]
async fn chat_status_updates_preserve_other_marks() {
    use crate::social::{RecordId, SocialStore};

    let owner = Ed25519Signer::from_seed(&[1; 32]).key().clone();
    let store = MemorySocialStore::new(owner).unwrap();
    let mut tx = store.begin().await.unwrap();
    let now = UnixMillis::new(1).unwrap();
    let mut marks = records::Marks::default();
    marks
        .quotes
        .insert("reply".into(), "untrusted quote".into());
    records::put_marks(tx.as_mut(), "message", &marks, None, now)
        .await
        .unwrap();
    assert!(
        records::put_status(tx.as_mut(), "message", ChatMessageStatus::Sent, now)
            .await
            .unwrap()
    );
    assert!(
        !records::put_status(tx.as_mut(), "message", ChatMessageStatus::Sent, now)
            .await
            .unwrap()
    );
    let (marks, _) = records::load_marks(tx.as_mut(), "message")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(marks.status, Some(ChatMessageStatus::Sent));
    assert_eq!(marks.quotes["reply"], "untrusted quote");
    assert!(
        tx.load_opaque(
            "chat_status",
            &RecordId::new("message").unwrap(),
            crate::record::RecordLimits::DEFAULT,
        )
        .await
        .unwrap()
        .is_none()
    );
    tx.rollback().await;
}

async fn seeded() -> (PeerCore, PeerKey, String) {
    let network = LoopbackNetwork::default();
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(local.key().clone()).unwrap());
    let thread = ThreadRecord {
        thread_id: pair_thread(local.key(), &friend).unwrap(),
        members: vec![local.key().clone(), friend.clone()],
        created_at: 1_000,
    };
    let messages: Vec<_> = (1..=3)
        .map(|n| {
            StoredChatMessage::new(
                &format!("t1-{n}"),
                &thread.thread_id,
                friend.clone(),
                n * 1_000,
                "hi",
            )
        })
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
    (PeerCore::open(options).unwrap(), friend, thread.thread_id)
}

fn cursor(n: i64) -> ChatCursor {
    ChatCursor {
        at: n * 1_000,
        id: format!("t1-{n}"),
    }
}

#[tokio::test]
async fn send_checks_the_thread_and_text_before_answering_unavailable() {
    #[derive(Clone)]
    struct Capture(Arc<std::sync::Mutex<Vec<u8>>>);
    impl std::io::Write for Capture {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let output = Arc::new(std::sync::Mutex::new(Vec::new()));
    let writer = Capture(output.clone());
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    let _subscriber = tracing::subscriber::set_default(subscriber);
    let (core, _, thread) = seeded().await;
    let chat = core.chat();
    let code = |result: Result<String, ChatError>| result.unwrap_err().code;
    assert_eq!(
        code(chat.send("missing", "sensitive-chat-input").await),
        ChatErrorCode::NotFound
    );
    assert_eq!(
        code(chat.send(&thread, "  ").await),
        ChatErrorCode::InvalidText
    );
    let long = "x".repeat(4_001);
    let refused = chat.send(&thread, &long).await.unwrap_err();
    let limit = refused.limit.unwrap();
    assert_eq!(
        (limit.limit, limit.max, limit.current),
        (SocialLimitName::ChatText, 4_000, 4_001)
    );
    assert_eq!(
        code(chat.send(&thread, "hi").await),
        ChatErrorCode::Unavailable
    );
    let logs = String::from_utf8(output.lock().unwrap().clone()).unwrap();
    assert!(logs.contains("chat.send_refused"));
    assert!(logs.contains("invalid_text"));
    assert!(logs.contains("limit_reached"));
    assert!(logs.contains("chatText"));
    assert!(!logs.contains("sensitive-chat-input"));
}

#[tokio::test]
async fn open_answers_unavailable_only_for_a_friend() {
    let (core, stranger, _) = seeded().await;
    let refused = core.chat().open(&stranger).await.unwrap_err();
    assert_eq!(refused.code, ChatErrorCode::NotAFriend);
}

#[tokio::test]
async fn the_read_marker_only_moves_forward() {
    let (core, _, thread) = seeded().await;
    let chat = core.chat();
    let missing = chat.mark_read("missing", &cursor(1)).await.unwrap_err();
    assert_eq!(missing.code, ChatErrorCode::NotFound);
    chat.mark_read(&thread, &cursor(2)).await.unwrap();
    chat.mark_read(&thread, &cursor(1)).await.unwrap();
    let snapshot = core.snapshot().await.unwrap().chat;
    assert_eq!(snapshot.threads[0].read_up_to, Some(cursor(2)));
    assert_eq!(snapshot.unread_total, 1);
}

#[tokio::test]
async fn a_page_is_clamped_and_an_unknown_thread_is_empty() {
    let (core, _, thread) = seeded().await;
    let chat = core.chat();
    let zero = OrderedPage::Before {
        cursor: None,
        limit: 0,
    };
    let page = chat.messages(&thread, zero.clone()).await.unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.next, Some(cursor(3)));
    assert_eq!(
        chat.messages("missing", zero).await.unwrap(),
        ChatPage::default()
    );
}
