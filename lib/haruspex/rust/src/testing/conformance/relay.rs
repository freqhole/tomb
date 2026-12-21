//! the relay store conformance suite: the shared fixture `fixtures/relay/caps.json`, run on a
//! fresh store per case, plus the item id vectors.

use std::collections::HashMap;
use std::future::Future;

use serde::Deserialize;

use crate::identity::PeerKey;
use crate::relay::{relay_item_id, RelayItem, RelayPolicy, RelayPutResult, RelayStore};
use crate::social::UnixMillis;

const DEFAULT_KIND: &str = "haruspex:friend-request";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    default_policy: RelayPolicy,
    peers: HashMap<String, PeerKey>,
    item_ids: Vec<ItemIdVector>,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemIdVector {
    kind: String,
    payload_hex: String,
    id: String,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    policy: RelayPolicy,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Step {
    Put {
        put: FixtureItem,
        expect: RelayPutResult,
    },
    ForTarget {
        #[serde(rename = "forTarget")]
        for_target: String,
        limit: usize,
        expect: Vec<HashMap<String, serde_json::Value>>,
    },
    Remove {
        remove: Vec<String>,
    },
    Expire {
        expire: i64,
        expect: u64,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureItem {
    kind: Option<String>,
    payload: String,
    #[serde(default)]
    pad_to: usize,
    target: String,
    from: Option<String>,
    handed_by: String,
    expires_at: i64,
    received_at: i64,
}

fn millis(value: i64) -> UnixMillis {
    UnixMillis::new(value).unwrap()
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("../../../fixtures/relay/caps.json")).unwrap()
}

/// the item in fixture terms, for comparing against the fields an expected entry names.
fn described(item: &RelayItem, names: &HashMap<&PeerKey, &str>) -> serde_json::Value {
    let text = String::from_utf8(item.payload.clone()).unwrap();
    serde_json::json!({
        "payload": text.trim_end_matches('.'),
        "kind": item.kind,
        "target": names[&item.target],
        "from": names[&item.from],
        "handedBy": names[&item.handed_by],
        "expiresAt": item.expires_at.get(),
        "receivedAt": item.received_at.get(),
    })
}

pub(crate) async fn run<F, Fut>(fresh: F)
where
    F: Fn() -> Fut,
    Fut: Future<Output = Box<dyn RelayStore>>,
{
    let fixture = fixture();
    assert_eq!(fixture.default_policy, RelayPolicy::default());
    for vector in &fixture.item_ids {
        let payload = hex::decode(&vector.payload_hex).unwrap();
        assert_eq!(relay_item_id(&vector.kind, &payload), vector.id);
    }
    let peer = |name: &str| fixture.peers[name].clone();
    let names: HashMap<&PeerKey, &str> = fixture
        .peers
        .iter()
        .map(|(name, key)| (key, name.as_str()))
        .collect();

    for case in &fixture.cases {
        let store = fresh().await;
        for (index, step) in case.steps.iter().enumerate() {
            let at = format!("{}: step {index}", case.name);
            match step {
                Step::Put { put, expect } => {
                    let mut payload = put.payload.clone().into_bytes();
                    payload.resize(payload.len().max(put.pad_to), b'.');
                    let item = RelayItem::new(
                        put.kind.as_deref().unwrap_or(DEFAULT_KIND),
                        peer(&put.target),
                        peer(put.from.as_deref().unwrap_or("carol")),
                        payload,
                        millis(put.expires_at),
                        peer(&put.handed_by),
                        millis(put.received_at),
                    );
                    assert_eq!(
                        store.put(&item, &case.policy).await.unwrap(),
                        *expect,
                        "{at}"
                    );
                }
                Step::ForTarget {
                    for_target,
                    limit,
                    expect,
                } => {
                    let held = store.for_target(&peer(for_target), *limit).await.unwrap();
                    assert_eq!(held.len(), expect.len(), "{at}");
                    for (item, expected) in held.iter().zip(expect) {
                        let actual = described(item, &names);
                        for (key, value) in expected {
                            assert_eq!(&actual[key], value, "{at}: {key}");
                        }
                    }
                }
                Step::Remove { remove } => {
                    let ids: Vec<_> = remove
                        .iter()
                        .map(|payload| relay_item_id(DEFAULT_KIND, payload.as_bytes()))
                        .collect();
                    store.remove(&ids).await.unwrap();
                }
                Step::Expire { expire, expect } => {
                    assert_eq!(
                        store.expire(millis(*expire)).await.unwrap(),
                        *expect,
                        "{at}"
                    );
                }
            }
        }
    }
}
