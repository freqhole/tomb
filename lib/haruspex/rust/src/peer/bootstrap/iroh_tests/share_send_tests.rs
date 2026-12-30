use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{json, Value};

use crate::{
    identity::signing::{base64url_decode, base64url_encode},
    inbox::{inbox_deterministic_id, InboxItemBody, InboxStore},
    peer::{bridge_handle, PeerRelayOptions, ShareFilter},
    protocol::{INBOX_ITEM_KIND, RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION},
    social::{Reachability, SqliteSocialStore},
    testing::peer::{cast_key, CastName},
};

use super::*;

fn request(to: &PeerKey, expires_at: i64) -> Value {
    json!({"method":"shares_send","params":{"draft":{
        "recipients":[{"kind":"friend","peer":to}],
        "appId":"radio", "summary":{"title":"record swap playlist"},
        "payloadRef":{"target":"app","url":"radio://playlist/record-swap"},
        "expiresAt":expires_at,
    }}})
}

async fn next(stream: &dyn Stream) -> Option<Value> {
    stream
        .next_frame()
        .await
        .unwrap()
        .map(|bytes| serde_json::from_slice(&bytes).unwrap())
}

async fn send(stream: &dyn Stream, value: &Value) {
    stream
        .send(serde_json::to_vec(value).unwrap())
        .await
        .unwrap();
}

async fn probe(
    network: &LoopbackNetwork,
    from: &PeerKey,
    to: &PeerKey,
    features: Option<Value>,
    message: &Value,
) -> Option<Value> {
    let stream = network
        .probe_transport_for(from.clone())
        .dial(to)
        .await
        .unwrap();
    if let Some(features) = features {
        send(
            stream.as_ref(),
            &json!({"type":"hello","v":1,"nodeId":from,
            "capabilities":{"browse":"knock","features":features}}),
        )
        .await;
        assert_eq!(next(stream.as_ref()).await.unwrap()["type"], "hello-ok");
    }
    send(stream.as_ref(), message).await;
    let reply = tokio::time::timeout(std::time::Duration::from_secs(1), next(stream.as_ref()))
        .await
        .unwrap_or(None);
    stream.close();
    reply
}

fn delivery(wire: &Value) -> InboxItemDelivery {
    serde_json::from_slice(
        &base64url_decode(wire["items"][0]["payload"].as_str().unwrap()).unwrap(),
    )
    .unwrap()
}

fn updated(wire: &Value, edit: impl FnOnce(&mut Value)) -> Value {
    let mut body = serde_json::to_value(delivery(wire)).unwrap();
    edit(&mut body);
    let mut wire = wire.clone();
    wire["items"][0]["id"] = json!(inbox_deterministic_id(
        &serde_json::from_value(body["from"].clone()).unwrap(),
        body["kind"].as_str().unwrap(),
        body["source_item_id"].as_str().unwrap(),
    )
    .unwrap());
    wire["items"][0]["payload"] = json!(base64url_encode(&serde_json::to_vec(&body).unwrap()));
    wire
}

#[tokio::test]
async fn share_send_requires_exact_sqlite_intake_on_the_negotiated_stream() {
    let network = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::default());
    let messages = Arc::new(Mutex::new(Vec::new()));
    let nancy = seeded_peer("nancy", &network, clock.clone(), messages.clone(), false).await;
    let pool = crate::testing::open_in_memory().await;
    let from = cast_key(CastName::Nancy);
    let to = cast_key(CastName::Sluggo);
    let sqlite = Arc::new(SqliteSocialStore::new(pool, to.clone()).unwrap());
    let sluggo = seeded_peer_with_store(
        "sluggo",
        &network,
        clock.clone(),
        messages,
        false,
        |_| sqlite.clone(),
        |options| {
            options.reachability = Reachability::Open;
            options.relay = Some(PeerRelayOptions::new(Arc::new(
                crate::relay::MemoryRelayStore::default(),
            )));
        },
    )
    .await;
    let inbox = SocialInboxStore::for_peer(sqlite);
    let frames = network.tap();
    let expiry = clock.now().get() + 60_000;
    let reply = bridge_handle(&nancy, request(to, expiry)).await;
    let wire: Value = frames
        .lock()
        .unwrap()
        .iter()
        .filter_map(|bytes| serde_json::from_slice::<Value>(bytes).ok())
        .find(|v| v["type"] == "haruspex:relay-items" && v["items"][0]["kind"] == INBOX_ITEM_KIND)
        .unwrap();
    let item = delivery(&wire);
    let draft = &request(to, expiry)["params"]["draft"];
    assert_eq!(json!(item.open), json!([draft["payloadRef"]]));
    assert_eq!(json!(item.summary)["title"], draft["summary"]["title"]);
    assert_eq!(json!(item.app), draft["appId"]);
    let id = inbox_deterministic_id(from, "share", &item.source_item_id).unwrap();
    assert_eq!(
        reply,
        json!({"ok":true,"value":{
            "itemId":id, "recipientCount":1, "expiresAt":expiry,
            "delivery":{"delivered":[to],"deferred":[],"failed":[]},
        }})
    );
    let row = inbox.get(&id).await.unwrap().unwrap();
    assert_eq!(row.body, InboxItemBody::from_delivery(&item));
    assert_eq!(row.ext, item.ext);
    assert_eq!(row.extra, item.extra);

    let taken = json!({"type":"haruspex:relay-taken","v":1,"ids":[id]});
    let features = || Some(json!({"inbox":1}));
    sluggo
        .shares()
        .mark_read(&format!("item:{id}"))
        .await
        .unwrap();
    let row = inbox.get(&id).await.unwrap().unwrap();
    assert_eq!(
        probe(&network, from, to, features(), &wire).await,
        Some(taken)
    );
    assert_eq!(inbox.get(&id).await.unwrap().unwrap(), row);

    for (field, value, code) in [
        ("to", json!([from]), "invalid_share"),
        ("expires_at", json!(clock.now().get()), "expired"),
        ("summary", json!({"title":"different"}), "invalid_share"),
    ] {
        let changed = updated(&wire, |body| body[field] = value);
        let refusal = probe(&network, from, to, features(), &changed)
            .await
            .unwrap();
        assert_eq!(refusal["type"], "error");
        assert_eq!(refusal["code"], code);
    }
    let outsider = cast_key(CastName::Fritzi);
    let unsent = updated(&wire, |body| body["source_item_id"] = json!("never-stored"));
    assert!(probe(&network, from, to, None, &unsent).await.is_none());
    let dropped_id = inbox_deterministic_id(from, "share", "never-stored").unwrap();
    let relay_features = Some(json!({(RELAY_ITEMS_FEATURE): RELAY_ITEMS_VERSION}));
    assert_eq!(
        probe(&network, from, to, relay_features, &unsent).await,
        Some(json!({"type":"haruspex:relay-taken","v":1,"ids":[dropped_id]})),
    );
    assert!(inbox.get(&dropped_id).await.unwrap().is_none());
    let unsent = updated(&unsent, |body| body["from"] = json!(outsider));
    let refusal = probe(&network, outsider, to, features(), &unsent)
        .await
        .unwrap();
    assert_eq!(refusal["code"], "not_a_friend");
    assert_eq!(
        sluggo
            .shares()
            .list(ShareFilter::default())
            .await
            .unwrap()
            .total,
        1
    );
    assert_eq!(inbox.get(&id).await.unwrap().unwrap(), row);
}

#[tokio::test]
async fn share_send_does_not_report_delivery_without_an_exact_receipt() {
    let network = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::default());
    let nancy = seeded_peer("nancy", &network, clock.clone(), Default::default(), false).await;
    let to = cast_key(CastName::Sluggo);
    let transport = network.transport_for(to.clone());
    let request = request(to, clock.now().get() + 60_000);
    assert_eq!(
        bridge_handle(&nancy, request.clone()).await["error"]["code"],
        "unreachable"
    );
    for (supported, receipt, code) in [
        (false, Value::Null, "unreachable"),
        (true, Value::Null, "unreachable"),
        (
            true,
            json!({"type":"haruspex:relay-taken","v":1,"ids":["00".repeat(32)]}),
            "unreachable",
        ),
        (
            true,
            json!({"type":"haruspex:relay-ack","v":1,"result":"stored"}),
            "unreachable",
        ),
        (
            true,
            json!({"type":"error","v":1,"code":"expired","message":"untrusted remote detail"}),
            "expired",
        ),
    ] {
        let offered = Arc::new(AtomicBool::new(false));
        let seen = offered.clone();
        let close = transport
            .on_stream(Arc::new(move |_, stream| {
                let mut receipt = receipt.clone();
                let seen = seen.clone();
                Box::pin(async move {
                    let hello = next(stream.as_ref()).await.unwrap();
                    if hello["capabilities"]["features"] != json!({"inbox":1}) {
                        // the seeded peer also opens background avatar streams.
                        stream.close();
                        return Ok(());
                    }
                    assert_eq!(hello["type"], "hello");
                    seen.store(true, Ordering::Relaxed);
                    let features = if supported {
                        json!({"inbox":1})
                    } else {
                        json!({(RELAY_ITEMS_FEATURE):RELAY_ITEMS_VERSION})
                    };
                    send(
                        stream.as_ref(),
                        &json!({"type":"hello-ok","v":1,"nodeId":to,
                    "capabilities":{"browse":"knock","features":features}}),
                    )
                    .await;
                    if supported {
                        let frame = next(stream.as_ref()).await.unwrap();
                        assert_eq!(frame["type"], "haruspex:relay-items");
                        assert_eq!(frame["items"].as_array().unwrap().len(), 1);
                        assert_eq!(frame["items"][0]["kind"], INBOX_ITEM_KIND);
                        if receipt["type"] == "haruspex:relay-ack" {
                            receipt["id"] = frame["items"][0]["id"].clone();
                        }
                        if !receipt.is_null() {
                            send(stream.as_ref(), &receipt).await;
                        }
                        stream.close();
                    } else {
                        assert!(
                            next(stream.as_ref()).await.is_none(),
                            "sent a payload without inbox=1"
                        );
                    }
                    Ok(())
                })
            }))
            .on_drop();
        let reply = bridge_handle(&nancy, request.clone()).await;
        assert_eq!(reply["ok"], false, "{reply}");
        assert_eq!(reply["error"]["code"], code);
        assert!(!reply["error"]["message"]
            .as_str()
            .unwrap()
            .contains("untrusted"));
        network.settle().await.unwrap();
        assert!(offered.load(Ordering::Relaxed));
        close.cancel();
    }
    assert_eq!(nancy.snapshot().await.unwrap().outbox.pending, 0);
}
