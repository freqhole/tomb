use std::sync::Arc;

use crate::{
    identity::{Ed25519Signer, PeerKey},
    social::{
        MemorySocialStore, OrderedCursor, OrderedPage, SenderProfile, SocialLimitName, SocialStore,
    },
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
    use serde_json::{json, Value};

    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../../fixtures/chat/content.json")).unwrap();
    for case in cases {
        let mut body = case["body"].clone();
        if let Some(repeat) = case.get("repeat") {
            let field = body.pointer_mut(repeat["path"].as_str().unwrap()).unwrap();
            *field = json!(field
                .as_str()
                .unwrap()
                .repeat(repeat["count"].as_u64().unwrap() as usize));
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
    use serde_json::{json, Value};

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
    assert!(records::resolve_replies(tx.as_mut(), "first", target, now)
        .await
        .unwrap()
        .is_empty());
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
    let held = ["garden".to_owned()];
    assert!(
        records::put_status(tx.as_mut(), "message", ChatMessageStatus::Sent, &held, now)
            .await
            .unwrap()
    );
    assert!(
        !records::put_status(tx.as_mut(), "message", ChatMessageStatus::Sent, &held, now)
            .await
            .unwrap()
    );
    assert!(records::put_status(
        tx.as_mut(),
        "message",
        ChatMessageStatus::Delivered,
        &[],
        now
    )
    .await
    .unwrap());
    assert!(
        !records::put_status(tx.as_mut(), "message", ChatMessageStatus::Failed, &[], now)
            .await
            .unwrap()
    );
    let (marks, _) = records::load_marks(tx.as_mut(), "message")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(marks.status, Some(ChatMessageStatus::Delivered));
    assert_eq!(marks.held_by, held);
    assert_eq!(marks.quotes["reply"], "untrusted quote");
    assert!(tx
        .load_opaque(
            "chat_status",
            &RecordId::new("message").unwrap(),
            crate::record::RecordLimits::DEFAULT,
        )
        .await
        .unwrap()
        .is_none());
    tx.rollback().await;
}

async fn seeded() -> (PeerCore, PeerKey, String) {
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
    (open_core(store, local), friend, thread.thread_id)
}

fn open_core(store: Arc<dyn SocialStore>, local: Arc<Ed25519Signer>) -> PeerCore {
    let network = LoopbackNetwork::default();
    PeerCore::open(PeerOptions::new(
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
    ))
    .unwrap()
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

#[tokio::test]
async fn chat_read_receipts_use_cursor_order_and_ignore_siblings() {
    use serde_json::Value;

    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../../fixtures/chat/apply.json")).unwrap();
    let case = cases
        .iter()
        .find(|case| case["name"] == "read-cursor-beats-receipt-clock")
        .unwrap();
    let (core, friend, _) = seeded().await;
    let owner = core.inner.key().clone();
    let thread = case["thread"].as_str().unwrap();
    let fixture = case["messages"].as_array().unwrap();
    let now = UnixMillis::new(1_000).unwrap();
    let messages: Vec<_> = fixture
        .iter()
        .map(|item| {
            let mut message = StoredChatMessage::new(
                item["id"].as_str().unwrap(),
                thread,
                owner.clone(),
                item["at"].as_i64().unwrap(),
                "authored",
            );
            message.status = Some(ChatMessageStatus::Delivered);
            message
        })
        .collect();
    let mut events = case["events"].as_array().unwrap().clone();
    let mut orders = Vec::new();
    // replay every ordering with an independent receipt row.
    permutations(&mut events, 0, &mut |events| orders.push(events.to_vec()));
    for (index, events) in orders.into_iter().enumerate() {
        let thread = format!("{thread}-{index}");
        let mut messages = messages.clone();
        for message in &mut messages {
            message.thread_id.clone_from(&thread);
        }
        write_chat_history(
            core.inner.options.store.as_ref(),
            &ThreadRecord {
                thread_id: thread.clone(),
                members: vec![owner.clone(), friend.clone()],
                created_at: 0,
            },
            &messages,
        )
        .await
        .unwrap();
        for event in events.iter().chain(&events) {
            let sender = if event["sender"] == case["owner"] {
                &owner
            } else {
                &friend
            };
            receive::apply_parsed(
                &core.inner,
                backlog::Scope {
                    conversation: thread.clone(),
                    sender: sender.clone(),
                    peer: friend.clone(),
                },
                content::parse(&serde_json::to_vec(&event["body"]).unwrap(), 4_000),
                now,
                None,
            )
            .await
            .unwrap();
        }
        let mut tx = core.inner.options.store.begin().await.unwrap();
        let read = records::load_marks(tx.as_mut(), &thread)
            .await
            .unwrap()
            .unwrap()
            .0
            .recipient_read;
        assert_eq!(
            serde_json::to_value(read).unwrap(),
            case["expect"]["readUpTo"]
        );
        let page = records::page_messages(
            tx.as_mut(),
            &thread,
            &OrderedPage::Before {
                cursor: None,
                limit: 3,
            },
        )
        .await
        .unwrap();
        let statuses = page
            .into_iter()
            .rev()
            .map(|row| row.status)
            .collect::<Vec<_>>();
        assert_eq!(
            serde_json::to_value(statuses).unwrap(),
            case["expect"]["statuses"]
        );
        tx.rollback().await;
    }
}

#[tokio::test]
async fn chat_rapid_reads_reuse_one_pending_receipt_and_only_for_a_pair() {
    let (core, friend, thread) = seeded().await;
    let ctx = &core.inner;
    let ids = [
        "00000000000000000000000000000001",
        "00000000000000000000000000000002",
    ];
    let store = &ctx.options.store;
    let mut tx = store.begin().await.unwrap();
    let now = UnixMillis::new(500).unwrap();
    let group = ThreadRecord {
        thread_id: "group".into(),
        members: vec![
            ctx.key().clone(),
            friend.clone(),
            Ed25519Signer::from_seed(&[3; 32]).key().clone(),
        ],
        created_at: 0,
    };
    records::put_thread(tx.as_mut(), &group).await.unwrap();
    let sibling = ThreadRecord {
        thread_id: "sibling".into(),
        members: vec![ctx.key().clone()],
        created_at: 0,
    };
    records::put_thread(tx.as_mut(), &sibling).await.unwrap();
    for thread in [&thread, &group.thread_id, &sibling.thread_id] {
        for (index, id) in ids.into_iter().enumerate() {
            records::put_record(
                tx.as_mut(),
                &records::ChatHistoryEntry {
                    message: StoredChatMessage::new(
                        id,
                        thread,
                        friend.clone(),
                        4_000 + index as i64,
                        "incoming",
                    ),
                    nonce: id.into(),
                    edit: None,
                },
            )
            .await
            .unwrap();
        }
    }
    let old = ChatCursor {
        at: 4_000,
        id: ids[0].into(),
    };
    let newest = ChatCursor {
        at: 4_001,
        id: ids[1].into(),
    };
    for other in [&group.thread_id, &sibling.thread_id] {
        assert!(send::queue_read(ctx, tx.as_mut(), other, &newest, &[], now)
            .await
            .unwrap()
            .is_none());
    }
    let first = send::queue_read(ctx, tx.as_mut(), &thread, &old, &[], now)
        .await
        .unwrap()
        .unwrap();
    let next = send::queue_read(
        ctx,
        tx.as_mut(),
        &thread,
        &newest,
        std::slice::from_ref(&first),
        now,
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(first.id, next.id);
    assert!(
        send::queue_read(ctx, tx.as_mut(), &thread, &old, &[next], now)
            .await
            .unwrap()
            .is_none()
    );
    let (_, body) = records::load_out(tx.as_mut(), &first.id)
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(body, Some(records::OutBody::Plain { content, .. }) if matches!(&content.kind, content::Kind::Read { to } if to == ids[1]))
    );
    tx.commit().await.unwrap();
    for other in [&group.thread_id, &sibling.thread_id] {
        core.chat().mark_read(other, &newest).await.unwrap();
        assert_eq!(ctx.chat_reads().await.unwrap().get(other), Some(&newest));
    }
}

#[tokio::test]
async fn chat_clear_memory() {
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let store = MemorySocialStore::new(signer.key().clone()).unwrap();
    clear_round_trip(Arc::new(store), signer).await;
}

#[tokio::test]
async fn cleared_friendship_lines_do_not_consume_history_page_limits() {
    let signer = Ed25519Signer::from_seed(&[1; 32]);
    let store = MemorySocialStore::new(signer.key().clone()).unwrap();
    let mut tx = store.begin().await.unwrap();
    for (id, at, content_type, deleted) in [
        ("hidden-before", 50, FRIENDSHIP_CONTENT_TYPE, true),
        ("visible-before", 40, CHAT_CONTENT_TYPE, false),
        ("visible-after", 30, CHAT_CONTENT_TYPE, false),
        ("hidden-after", 20, FRIENDSHIP_CONTENT_TYPE, true),
    ] {
        let mut message = StoredChatMessage::new(
            id,
            "thread",
            signer.key().clone(),
            at,
            if deleted { "" } else { id },
        );
        message.content_type = content_type.to_owned();
        if deleted {
            message.deleted = Some(ChatDeletion {
                at,
                scope: ChatDeleteScope::Me,
            });
        }
        records::put_record(
            tx.as_mut(),
            &records::ChatHistoryEntry {
                message,
                nonce: id.to_owned(),
                edit: None,
            },
        )
        .await
        .unwrap();
    }

    let before = records::page_messages(
        tx.as_mut(),
        "thread",
        &OrderedPage::Before {
            cursor: None,
            limit: 1,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        before
            .iter()
            .map(|message| message.id.as_str())
            .collect::<Vec<_>>(),
        ["visible-before"]
    );

    let after = records::page_messages(
        tx.as_mut(),
        "thread",
        &OrderedPage::After {
            cursor: OrderedCursor {
                at: 10,
                id: "cursor".to_owned(),
            },
            limit: 1,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        after
            .iter()
            .map(|message| message.id.as_str())
            .collect::<Vec<_>>(),
        ["visible-after"]
    );
    tx.rollback().await;
}

#[tokio::test]
async fn chat_clear_sqlite() {
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let pool = crate::testing::open_in_memory().await;
    let store = crate::social::SqliteSocialStore::new(pool, signer.key().clone()).unwrap();
    clear_round_trip(Arc::new(store), signer).await;
}

async fn clear_round_trip(store: Arc<dyn SocialStore>, signer: Arc<Ed25519Signer>) {
    use crate::{
        inbox::read_model::InboxListOptions,
        social::{OrderedEntry, ORDERED_PAGE_MAX},
    };

    let peer = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let other = Ed25519Signer::from_seed(&[3; 32]).key().clone();
    let thread = pair_thread(signer.key(), &peer).unwrap();
    let untouched = pair_thread(signer.key(), &other).unwrap();
    let core = open_core(store.clone(), signer.clone());
    core.idle().await.unwrap();
    let now = UnixMillis::new(1_000).unwrap();
    let scope = backlog::Scope {
        conversation: thread.clone(),
        sender: peer.clone(),
        peer: peer.clone(),
    };
    let receive = |body| {
        receive::apply_parsed(
            &core.inner,
            scope.clone(),
            content::Parsed::Known(body),
            now,
            None,
        )
    };
    let nonce = "00000000000000000000000000000001";
    let old = content::ChatContent::text(nonce.into(), 900, "clear this");
    receive(old.clone()).await.unwrap();
    let bulk: Vec<_> = (1..=ORDERED_PAGE_MAX)
        .map(|i| {
            StoredChatMessage::new(
                &format!("history-{i}"),
                &thread,
                peer.clone(),
                i as i64,
                "private history",
            )
        })
        .collect();
    for (id, friend, messages) in [
        (&thread, &peer, bulk.as_slice()),
        (
            &untouched,
            &other,
            &[StoredChatMessage::new(
                "other",
                &untouched,
                other.clone(),
                1,
                "keep this",
            )][..],
        ),
    ] {
        write_chat_history(
            store.as_ref(),
            &ThreadRecord {
                thread_id: id.clone(),
                members: vec![signer.key().clone(), friend.clone()],
                created_at: 0,
            },
            messages,
        )
        .await
        .unwrap();
    }
    core.chat()
        .mark_read(&thread, &bulk[0].cursor())
        .await
        .unwrap();
    let scope_other = backlog::Scope {
        conversation: untouched.clone(),
        sender: other.clone(),
        peer: other.clone(),
    };
    receive::apply_parsed(
        &core.inner,
        scope_other,
        content::Parsed::Known(content::ChatContent::text(
            nonce.into(),
            901,
            "unrelated notice",
        )),
        now,
        None,
    )
    .await
    .unwrap();
    let quote_target = "00000000000000000000000000000002";
    let mut tx = store.begin().await.unwrap();
    let quote = content::Reply {
        to: quote_target.into(),
        quote: Some("private quote".into()),
    };
    for stream in [&thread, &untouched] {
        records::remember_quote(
            tx.as_mut(),
            stream,
            "missing-parent-reply",
            Some(&quote),
            now,
        )
        .await
        .unwrap();
    }
    let read = ChatCursor {
        at: 4,
        id: "history-4".into(),
    };
    records::put_recipient_read(tx.as_mut(), &thread, read.clone(), now)
        .await
        .unwrap();
    // fail only after the first full page was replaced.
    tx.put_ordered(
        "chat_message",
        &thread,
        OrderedEntry {
            id: "bad".into(),
            at: 0,
            value: serde_json::Value::Null,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let inbox = core.inbox();
    let list = || inbox.list(InboxListOptions::default());
    assert!(core.chat().clear(&thread).await.is_err());
    assert!(list()
        .await
        .unwrap()
        .items
        .iter()
        .any(|item| item.target.id == thread));
    let preview = core
        .chat()
        .messages(
            &thread,
            OrderedPage::Before {
                cursor: None,
                limit: 1,
            },
        )
        .await
        .unwrap();
    assert_eq!(preview.items[0].text, "clear this");
    let mut tx = store.begin().await.unwrap();
    let valid = records::ChatHistoryEntry {
        message: StoredChatMessage::new("bad", &thread, peer.clone(), 0, "late page secret"),
        nonce: "bad".into(),
        edit: None,
    };
    tx.replace_ordered(
        "chat_message",
        &thread,
        "bad",
        serde_json::to_value(valid).unwrap(),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    receive(content::ChatContent::delete(
        "00000000000000000000000000000005".into(),
        910,
        nonce,
    ))
    .await
    .unwrap();
    let deleted = core
        .chat()
        .messages(
            &thread,
            OrderedPage::Before {
                cursor: None,
                limit: 1,
            },
        )
        .await
        .unwrap();
    assert!(deleted.items[0]
        .deleted
        .as_ref()
        .is_some_and(|row| row.scope == ChatDeleteScope::Everyone));
    assert_eq!(
        core.chat().clear("unknown").await.unwrap_err().code,
        ChatErrorCode::NotFound
    );
    core.chat().clear(&thread).await.unwrap();
    let items = list().await.unwrap().items;
    assert!(!items.iter().any(|item| item.target.id == thread));
    assert!(items.iter().any(|item| item.target.id == untouched));
    let mut tx = store.begin().await.unwrap();
    let (marks, _) = records::load_marks(tx.as_mut(), quote_target)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        marks.quotes.keys().collect::<Vec<_>>(),
        [&format!("{untouched}/missing-parent-reply")]
    );
    assert_eq!(
        records::load_marks(tx.as_mut(), &thread)
            .await
            .unwrap()
            .unwrap()
            .0
            .recipient_read,
        Some(read)
    );
    tx.rollback().await;
    core.shutdown().await.unwrap();

    let core = open_core(store, signer);
    core.idle().await.unwrap();
    let alerts = Arc::new(std::sync::Mutex::new(Vec::new()));
    let received = alerts.clone();
    let _subscription = core.subscribe_events(Arc::new(move |event| {
        if let crate::inbox::read_model::PeerEvent::Notification { notification } = event {
            received.lock().unwrap().push(notification.target.id);
        }
    }));
    let snapshot = core.chat().threads().await.unwrap();
    let cleared = snapshot.iter().find(|row| row.id == thread).unwrap();
    assert!(cleared.last_message.is_none());
    assert_eq!(cleared.unread, 0);
    assert_eq!(cleared.read_up_to, Some(bulk[0].cursor()));
    assert_eq!(
        snapshot
            .iter()
            .find(|row| row.id == untouched)
            .unwrap()
            .unread,
        2
    );
    let late_edit = content::ChatContent::edit(
        "00000000000000000000000000000003".into(),
        950,
        nonce,
        1,
        "never restore",
    );
    for body in [
        old,
        late_edit,
        content::ChatContent::delete("00000000000000000000000000000006".into(), 950, nonce),
        content::ChatContent::text(
            "00000000000000000000000000000004".into(),
            950,
            "new message",
        ),
    ] {
        receive::apply_parsed(
            &core.inner,
            scope.clone(),
            content::Parsed::Known(body),
            now,
            None,
        )
        .await
        .unwrap();
    }
    let page = core
        .chat()
        .messages(
            &thread,
            OrderedPage::Before {
                cursor: None,
                limit: ORDERED_PAGE_MAX,
            },
        )
        .await
        .unwrap();
    assert_eq!(page.items[0].text, "new message");
    assert_eq!(
        core.chat()
            .threads()
            .await
            .unwrap()
            .iter()
            .find(|row| row.id == thread)
            .unwrap()
            .unread,
        1
    );
    let old_rows = page.items[1..].iter().cloned().chain(
        core.chat()
            .messages(
                &thread,
                OrderedPage::Before {
                    cursor: page.next.clone(),
                    limit: ORDERED_PAGE_MAX,
                },
            )
            .await
            .unwrap()
            .items,
    );
    assert_eq!(
        old_rows
            .filter(|message| message.text.is_empty()
                && message
                    .deleted
                    .as_ref()
                    .is_some_and(|row| row.scope == ChatDeleteScope::Me))
            .count(),
        ORDERED_PAGE_MAX + 2
    );
    assert_eq!(
        core.inbox()
            .list(InboxListOptions::default())
            .await
            .unwrap()
            .items
            .iter()
            .filter(|item| item.target.id == thread)
            .count(),
        1
    );
    assert!(core
        .inner
        .outbox_active(send::CHAT_OUTBOX)
        .await
        .unwrap()
        .is_empty());
    core.idle().await.unwrap();
    assert_eq!(*alerts.lock().unwrap(), [thread]);
}
