use serde_json::{json, Value};

use crate::{
    identity::Ed25519Signer,
    inbox::{InboxItemDelivery, InboxSummary, OpenLink, NO_EXPIRY_AT},
    peer::{Clock, PeerOptions},
    record::{Envelope, Enveloped},
    social::{MemorySocialStore, SenderProfile},
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

use super::*;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../fixtures/peer/notifications.json")).unwrap()
}

fn assert_source(row: &InboxEntry, name: &str) {
    let projected = json!({"kind": row.kind, "state": row.state,
        "actions": row.actions.iter().map(|action| &action.id).collect::<Vec<_>>()});
    assert_eq!(projected, fixture()["sources"][name], "{name}");
}

#[test]
fn shared_notification_policy_and_delivery_window() {
    let fixture = fixture();
    let key = Ed25519Signer::from_seed(&[5; 32]).key().clone();
    for case in fixture["policyCases"].as_array().unwrap() {
        let kind = case["kind"].as_str().unwrap();
        let now = case["minuteUtc"].as_i64().unwrap() * 60_000;
        let mut row = entry(
            kind,
            "source",
            now,
            Some(person(&key, None)),
            if kind == "security" {
                "inbox-notification-security"
            } else {
                "inbox-summary-share"
            },
        );
        if kind == "share" {
            row.summary
                .values
                .insert("title".into(), json!("a rehearsal"));
        }
        row.app = case["app"].as_str().map(str::to_owned);
        if !case["state"].is_null() {
            row.state = serde_json::from_value(case["state"].clone()).unwrap();
        }
        let policy = serde_json::from_value(case["policy"].clone()).unwrap();
        let got = policy::notification_for(&row, &policy, now);
        let name = case["name"].as_str().unwrap();
        if case["body"].is_null() {
            assert!(got.is_none(), "{name}");
        } else {
            let got = got.unwrap_or_else(|| panic!("{name}"));
            assert_eq!(json!(got.body), case["body"], "{name}");
            assert_eq!(json!(got.urgency), case["urgency"], "{name}");
            assert_eq!(json!(got.actor.is_some()), case["actor"], "{name}");
        }
    }
    let spec = &fixture["delivery"];
    let now = spec["nextWindowAtMs"].as_i64().unwrap();
    let notification = |id: &str, kind| {
        let mut n = policy::notification_for(
            &entry(kind, id, 0, None, "inbox-notification-system"),
            &Default::default(),
            0,
        )
        .unwrap();
        n.group_key = format!("{kind}:{id}");
        n
    };
    let initial = notification(spec["initialTarget"].as_str().unwrap(), "share");
    let mut window = DeliveryWindow::default();
    assert!(window.admits(&initial, 0));
    assert!(!window.admits(&initial, 0));
    let accepted = 1
        + (1..spec["distinctTargets"].as_u64().unwrap())
            .filter(|id| window.admits(&notification(&id.to_string(), "share"), 0))
            .count();
    assert_eq!(json!(accepted), spec["firstAccepted"]);
    assert!(window.admits(&notification("first", "security"), 0));
    assert!(!window.admits(&initial, now - 1));
    assert!(window.admits(&initial, now));
}

fn share(id: &str, from: &PeerKey, to: &PeerKey, at: i64) -> crate::inbox::InboxItem {
    let delivery: InboxItemDelivery = serde_json::from_value(json!({
        "source_item_id": id, "kind": "share", "app": "radio", "from": from, "to": [to],
        "summary": InboxSummary::new("a rehearsal"), "offer": null,
        "open": [OpenLink::web("https://example.com/item")], "actions": ["open", "dismiss"],
        "expires_at": NO_EXPIRY_AT, "ext": {}, "extra": {},
    }))
    .unwrap();
    let mut envelope = Envelope::new(id, at).unwrap();
    envelope.rev = 1;
    Enveloped::new(
        envelope,
        crate::inbox::InboxItemBody::from_delivery(&delivery),
    )
    .unwrap()
}

#[tokio::test]
async fn shared_notification_projection_pages_actions_undo_and_no_restart_realert() {
    let key = Arc::new(Ed25519Signer::from_seed(&[5; 32]));
    let friend = Ed25519Signer::from_seed(&[6; 32]).key().clone();
    let store = Arc::new(MemorySocialStore::new(key.key().clone()).unwrap());
    let network = LoopbackNetwork::default();
    let clock = ManualClock::default();
    let deliveries = Arc::new(Mutex::new(Vec::new()));
    let options = || {
        let mut options = PeerOptions::new(
            SenderProfile {
                name: "nancy".into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            store.clone(),
            Arc::new(network.transport_for(key.key().clone())),
            key.clone(),
            Arc::new(clock.clone()),
            Arc::new(SeqIds::new("notification")),
        );
        let deliveries = deliveries.clone();
        options.notify = Some(Arc::new(move |notification| {
            deliveries.lock().unwrap().push(notification)
        }));
        options
    };
    let peer = PeerCore::open(options()).unwrap();
    peer.idle().await.unwrap();
    peer.inner.ensure_hydrated().await.unwrap();
    let now = clock.now().get();
    let inbox = peer.inbox();
    let watched = Arc::new(Mutex::new(Vec::new()));
    let watched_sink = watched.clone();
    let sub = peer.notifications().subscribe(
        Arc::new(move |item| watched_sink.lock().unwrap().push(item)),
        Some(Arc::new(|item| item.kind == "share")),
    );
    for id in ["share-b", "share-a"] {
        peer.inner
            .inbox()
            .insert_received(&share(id, &friend, key.key(), now))
            .await
            .unwrap();
    }
    inbox.refresh();
    peer.idle().await.unwrap();
    assert_eq!(*watched.lock().unwrap(), *deliveries.lock().unwrap());
    assert_eq!(deliveries.lock().unwrap().len(), 1);
    assert_eq!(peer.notifications().list(None).await.unwrap().len(), 1);
    let page = inbox
        .list(InboxListOptions {
            limit: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(page.total, 2);
    let row = &page.items[0];
    assert_source(row, "share");
    assert_eq!(
        inbox
            .list(InboxListOptions {
                after: page.next.clone(),
                ..Default::default()
            })
            .await
            .unwrap()
            .items[0]
            .id,
        "item:share-b"
    );
    assert_eq!(peer.snapshot().await.unwrap().inbox.unread, 2);
    assert!(inbox.act(&row.id, "open").await.unwrap().open.is_some());
    let undo = inbox.dismiss_all(InboxFilter::default()).await.unwrap();
    assert_eq!(peer.snapshot().await.unwrap().inbox.unread, 0);
    undo.undo().await.unwrap();
    assert_eq!(peer.snapshot().await.unwrap().inbox.unread, 1);
    let expired = inbox.dismiss_all(InboxFilter::default()).await.unwrap();
    clock.advance(expired.undo_ms).unwrap();
    assert_eq!(expired.undo().await, Err(InboxCommandError::UndoExpired));
    sub.cancel();
    peer.shutdown().await.unwrap();
    drop(peer);
    let peer = PeerCore::open(options()).unwrap();
    peer.inbox().refresh();
    peer.idle().await.unwrap();
    assert_eq!(deliveries.lock().unwrap().len(), 1);
    assert!(peer.notifications().list(None).await.unwrap().is_empty());
}

#[tokio::test]
async fn bulk_mark_read_only_changes_matching_unread_rows() {
    let signer = Arc::new(Ed25519Signer::from_seed(&[21; 32]));
    let key = signer.key().clone();
    let clock = ManualClock::default();
    let network = LoopbackNetwork::default();
    let options = PeerOptions::new(
        SenderProfile {
            name: "nancy".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        Arc::new(MemorySocialStore::new(key.clone()).unwrap()),
        Arc::new(network.transport_for(key)),
        signer,
        Arc::new(clock.clone()),
        Arc::new(SeqIds::new("bulk-mark-read")),
    );
    let peer = PeerCore::open(options).unwrap();
    peer.idle().await.unwrap();
    peer.inner.ensure_hydrated().await.unwrap();
    let at = clock.now().get();
    peer.inner.add_inbox_entry(entry(
        "group-invite",
        "invite",
        at,
        None,
        "inbox-summary-group",
    ));
    peer.inner.add_inbox_entry(entry(
        "friend-request",
        "request",
        at + 1,
        None,
        "inbox-summary-friend",
    ));

    peer.notifications()
        .mark_all_read(InboxFilter {
            kind: Some(InboxSelection::One("group-invite".into())),
            ..Default::default()
        })
        .await
        .unwrap();
    let read = peer
        .inbox()
        .list(InboxListOptions {
            filter: InboxFilter {
                state: Some(InboxSelection::One(InboxEntryState::Read)),
                ..Default::default()
            },
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        read.items
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["group-invite:invite"],
    );
    let unread = peer
        .inbox()
        .list(InboxListOptions {
            filter: InboxFilter {
                state: Some(InboxSelection::One(InboxEntryState::Unread)),
                ..Default::default()
            },
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        unread
            .items
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["friend-request:request"],
    );
    peer.notifications()
        .mark_all_read(InboxFilter::default())
        .await
        .unwrap();
    assert_eq!(peer.snapshot().await.unwrap().inbox.unread, 0,);
    peer.shutdown().await.unwrap();
}

#[tokio::test]
async fn shared_notification_policy_and_read_reach_sibling_without_realert() {
    use crate::{
        devices::{create_add_key, create_genesis, DeviceOpStore, MemoryDeviceOpStore, NewDevice},
        peer::{PeerDeviceOptions, PeerSyncOptions},
        social::PresenceAudience,
    };
    let laptop_key = Arc::new(Ed25519Signer::from_seed(&[15; 32]));
    let phone_key = Arc::new(Ed25519Signer::from_seed(&[16; 32]));
    let friend = Ed25519Signer::from_seed(&[17; 32]).key().clone();
    let identity = laptop_key.key().clone();
    let clock = ManualClock::default();
    let network = LoopbackNetwork::default();
    let genesis = create_genesis(&laptop_key).unwrap();
    let add = create_add_key(
        &identity,
        &laptop_key,
        NewDevice::Signer(&phone_key),
        vec![genesis.id.clone()],
        clock.now(),
    )
    .unwrap();
    let ops = Arc::new(MemoryDeviceOpStore::default());
    ops.put(&identity, &[genesis, add]).await.unwrap();
    let make_peer = |key: Arc<Ed25519Signer>, sibling: PeerKey, name: &'static str| {
        let mut options = PeerOptions::new(
            SenderProfile {
                name: name.into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            Arc::new(MemorySocialStore::new(identity.clone()).unwrap()),
            Arc::new(network.transport_for(key.key().clone())),
            key,
            Arc::new(clock.clone()),
            Arc::new(SeqIds::new(name)),
        );
        options.initial_audience = PresenceAudience::Nobody;
        let mut devices = PeerDeviceOptions::new(identity.clone(), ops.clone());
        devices.sync = Some(PeerSyncOptions::new(vec![sibling], Default::default()));
        options.devices = Some(devices);
        let deliveries = Arc::new(Mutex::new(Vec::new()));
        let sink = deliveries.clone();
        options.notify = Some(Arc::new(move |notification| {
            sink.lock().unwrap().push(notification)
        }));
        (PeerCore::open(options).unwrap(), deliveries)
    };
    let (laptop, laptop_deliveries) = make_peer(laptop_key, phone_key.key().clone(), "laptop");
    let (phone, phone_deliveries) = make_peer(phone_key, identity.clone(), "phone");
    laptop.idle().await.unwrap();
    phone.idle().await.unwrap();
    network.settle().await.unwrap();
    let spec = fixture();
    let mut policy: NotificationPolicy = serde_json::from_value(
        spec["sync"]["policyWrite"]["record"]["notification_policy"].clone(),
    )
    .unwrap();
    policy.quiet_hours = None;
    laptop
        .notifications()
        .set_policy(policy.clone())
        .await
        .unwrap();
    let id = spec["sync"]["entryWrite"]["record"]["id"].as_str().unwrap();
    let mut item = share(
        id.strip_prefix("item:").unwrap(),
        &friend,
        &identity,
        clock.now().get(),
    );
    item.body.app = "studio".into();
    laptop.inner.inbox().insert_received(&item).await.unwrap();
    laptop.inbox().refresh();
    laptop.idle().await.unwrap();
    laptop.notifications().mark_read(id).await.unwrap();
    laptop.sync_devices().await.unwrap();
    laptop.idle().await.unwrap();
    network.settle().await.unwrap();

    assert_eq!(phone.notifications().policy().await.unwrap(), policy);
    phone.inner.inbox().insert_received(&item).await.unwrap();
    phone.inbox().refresh();
    phone.idle().await.unwrap();
    assert!(phone_deliveries.lock().unwrap().is_empty());
    assert!(laptop_deliveries.lock().unwrap().iter().any(|item| {
        item.entry_id == id && item.body.key == "inbox-notification-open" && item.actor.is_none()
    }));
    let page = phone
        .inbox()
        .list(InboxListOptions::default())
        .await
        .unwrap();
    assert_eq!(
        page.items.iter().find(|row| row.id == id).unwrap().state,
        InboxEntryState::Read
    );
    assert_source(
        page.items
            .iter()
            .find(|row| row.kind == "security")
            .unwrap(),
        "deviceSecurity",
    );
    assert!(!phone
        .notifications()
        .list(None)
        .await
        .unwrap()
        .iter()
        .any(|item| item.entry_id == id));
}

#[tokio::test]
async fn app_added_item_is_one_informational_row() {
    let key = Arc::new(Ed25519Signer::from_seed(&[22; 32]));
    let admin = Ed25519Signer::from_seed(&[23; 32]).key().clone();
    let clock = ManualClock::default();
    let network = LoopbackNetwork::default();
    let options = PeerOptions::new(
        SenderProfile {
            name: "sluggo".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        Arc::new(MemorySocialStore::new(key.key().clone()).unwrap()),
        Arc::new(network.transport_for(key.key().clone())),
        key.clone(),
        Arc::new(clock.clone()),
        Arc::new(SeqIds::new("app-added")),
    );
    let peer = PeerCore::open(options).unwrap();
    peer.idle().await.unwrap();
    peer.inner.ensure_hydrated().await.unwrap();
    let mut item = share("app-added-a", &admin, key.key(), clock.now().get());
    item.body.kind = "app-added".into();
    item.body.app = "wall".into();
    item.body.open = Vec::new();
    item.body.actions = vec![crate::inbox::InboxAction::Dismiss];
    for _ in 0..2 {
        peer.inner.inbox().insert_received(&item).await.unwrap();
    }
    peer.inbox().refresh();
    peer.idle().await.unwrap();
    let rows = peer
        .inbox()
        .list(InboxListOptions {
            filter: InboxFilter {
                kind: Some(InboxSelection::One("app-added".into())),
                ..Default::default()
            },
            ..Default::default()
        })
        .await
        .unwrap()
        .items;
    let [row] = rows.as_slice() else {
        panic!("expected one app-added row, got {rows:?}");
    };
    assert_source(row, "appAdded");
    assert_eq!(row.summary.key, "inbox-notification-app-added");
    assert_eq!(row.summary.values["app"], "wall");
    peer.notifications().mark_read(&row.id).await.unwrap();
    assert_eq!(peer.snapshot().await.unwrap().inbox.unread, 0);
}

#[tokio::test]
async fn shared_notification_limit_and_expired_outbox_emit_distinct_events() {
    use crate::{
        peer::{
            GroupCreateOptions, GroupErrorCode, OutboxDelivery, OutboxDraft, OutboxItem, OutboxKind,
        },
        social::{SocialLimits, UnixMillis},
    };
    struct Unreachable;
    #[async_trait::async_trait]
    impl OutboxKind for Unreachable {
        async fn send(&self, _: &OutboxItem) -> OutboxDelivery {
            OutboxDelivery::Retry("unreachable".into())
        }
    }
    let key = Arc::new(Ed25519Signer::from_seed(&[15; 32]));
    let friend = Ed25519Signer::from_seed(&[17; 32]).key().clone();
    let clock = ManualClock::default();
    let network = LoopbackNetwork::default();
    let mut options = PeerOptions::new(
        SenderProfile {
            name: "nancy".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        Arc::new(MemorySocialStore::new(key.key().clone()).unwrap()),
        Arc::new(network.transport_for(key.key().clone())),
        key,
        Arc::new(clock.clone()),
        Arc::new(SeqIds::new("notification")),
    );
    options.notify_policy = Some(NotificationPolicy {
        kinds: BTreeMap::from([("system".into(), false)]),
        ..Default::default()
    });
    options.limits = SocialLimits::resolve([(SocialLimitName::Groups, 1.0)]);
    let peer = PeerCore::open(options).unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let capture = events.clone();
    let sub = peer.subscribe_events(Arc::new(move |event| capture.lock().unwrap().push(event)));
    peer.create_group("first", GroupCreateOptions::default())
        .await
        .unwrap();
    assert_eq!(
        peer.create_group("overflow", GroupCreateOptions::default())
            .await
            .unwrap_err()
            .code,
        GroupErrorCode::LimitReached
    );
    let spec = fixture();
    let id = spec["outboxExpiry"]["id"].as_str().unwrap();
    let delay = spec["outboxExpiry"]["afterMs"].as_i64().unwrap();
    peer.register_outbox_kind("fixture", Arc::new(Unreachable))
        .unwrap();
    peer.outbox()
        .enqueue(OutboxDraft {
            id: id.into(),
            kind: "fixture".into(),
            target: friend,
            payload_ref: "payload".into(),
            expires_at: Some(UnixMillis::new(clock.now().get() + delay).unwrap()),
        })
        .await
        .unwrap();
    clock.advance(delay).unwrap();
    peer.idle().await.unwrap();
    let page = peer
        .inbox()
        .list(InboxListOptions::default())
        .await
        .unwrap();
    let limit = page.items.iter().find(|row| row.kind == "system").unwrap();
    assert_source(limit, "limitReached");
    let failed = page
        .items
        .iter()
        .find(|row| row.kind == "request-failed")
        .unwrap();
    assert_source(failed, "outboxExpired");
    assert_eq!(
        peer.inbox().act(&failed.id, "retry").await,
        Err(InboxCommandError::InvalidAction)
    );
    let events = events.lock().unwrap();
    assert_eq!(
        events
            .iter()
            .filter(
                |event| matches!(event, PeerEvent::InboxEntry { entry } if entry.id == limit.id)
            )
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter_map(|event| match event {
                PeerEvent::Notification { notification } => Some(notification.entry_id.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>(),
        [&failed.id]
    );
    sub.cancel();
}
