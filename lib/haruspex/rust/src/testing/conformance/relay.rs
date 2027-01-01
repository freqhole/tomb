//! the relay store conformance suite: the shared fixtures `fixtures/relay/caps.json`,
//! `fixtures/relay/v2/store.json` and `fixtures/relay/backup/store.json` (write-key slots under
//! a hub class), run on a fresh store per case, plus the item id vectors.

use std::collections::HashMap;
use std::future::Future;

use serde::Deserialize;

use crate::identity::PeerKey;
use crate::relay::{
    relay_item_id, relay_kind, PurgeScope, RelayHubPolicy, RelayItem, RelayPolicy, RelayPutResult,
    RelayStore, RelayTarget, SlotBinding, VerifiedProof,
};
use crate::social::UnixMillis;

const DEFAULT_KIND: &str = "haruspex:friend-request";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    default_policy: Option<RelayPolicy>,
    peers: HashMap<String, String>,
    #[serde(default)]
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
    /// a write-key case: the store policy is the hub's for `class` (absent: no class applies).
    #[serde(default)]
    hub: Option<RelayHubPolicy>,
    #[serde(default)]
    class: Option<String>,
    steps: Vec<Step>,
}

impl Case {
    fn store_policy(&self) -> RelayPolicy {
        let Some(hub) = &self.hub else {
            return self.policy.clone();
        };
        let class = self
            .class
            .as_deref()
            .map(|name| hub.class(name).expect("a class the hub names"));
        hub.class_policy(
            &self.policy,
            relay_kind("haruspex:backup").expect("the backup row"),
            class,
        )
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Step {
    Put {
        put: FixtureItem,
        expect: RelayPutResult,
    },
    BindAndPut {
        #[serde(rename = "bindAndPut")]
        bind_and_put: FixtureItem,
        proof: FixtureProof,
        expect: RelayPutResult,
    },
    ForTarget {
        #[serde(rename = "forTarget")]
        for_target: String,
        limit: usize,
        expect: Vec<Expected>,
    },
    OfKinds {
        #[serde(rename = "ofKinds")]
        of_kinds: Vec<String>,
        limit: usize,
        expect: Vec<Expected>,
    },
    Get {
        get: String,
        ids: Vec<String>,
        expect: Vec<Expected>,
    },
    List {
        list: String,
        after: Option<String>,
        limit: usize,
        expect: Vec<Expected>,
    },
    Remove {
        remove: Vec<String>,
        target: Option<String>,
    },
    Retract {
        retract: Vec<String>,
        #[serde(rename = "handedBy")]
        handed_by: String,
        expect: u64,
    },
    Purge {
        purge: String,
        #[serde(rename = "handedBy")]
        handed_by: Option<String>,
        expect: u64,
    },
    Forget {
        forget: String,
        kinds: Vec<String>,
        expect: u64,
    },
    Forgotten {
        forgotten: String,
        expect: bool,
    },
    Slot {
        slot: String,
        kind: String,
        expect: Option<FixtureBinding>,
    },
    Expire {
        expire: i64,
        expect: u64,
    },
}

type Expected = HashMap<String, serde_json::Value>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureProof {
    write_pub: Option<String>,
    seq: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureBinding {
    write_pub: String,
    seq: u64,
    updated_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureItem {
    kind: Option<String>,
    suite: Option<String>,
    slot: Option<String>,
    payload: String,
    #[serde(default)]
    pad_to: usize,
    target: String,
    from: Option<String>,
    handed_by: String,
    charged_to: Option<String>,
    expires_at: i64,
    received_at: i64,
}

fn millis(value: i64) -> UnixMillis {
    UnixMillis::new(value).unwrap()
}

fn fixtures() -> [Fixture; 3] {
    [
        serde_json::from_str(include_str!("../../../fixtures/relay/caps.json")).unwrap(),
        serde_json::from_str(include_str!("../../../fixtures/relay/v2/store.json")).unwrap(),
        serde_json::from_str(include_str!("../../../fixtures/relay/backup/store.json")).unwrap(),
    ]
}

/// a fixture's names for targets and peers, both ways.
struct Names {
    targets: HashMap<String, RelayTarget>,
    back: HashMap<RelayTarget, String>,
}

impl Names {
    fn new(peers: &HashMap<String, String>) -> Self {
        let targets: HashMap<String, RelayTarget> = peers
            .iter()
            .map(|(name, text)| (name.clone(), text.parse().unwrap()))
            .collect();
        let back = targets
            .iter()
            .map(|(name, target)| (target.clone(), name.clone()))
            .collect();
        Self { targets, back }
    }

    fn target(&self, name: &str) -> RelayTarget {
        self.targets[name].clone()
    }

    fn peer(&self, name: &str) -> PeerKey {
        match self.target(name) {
            RelayTarget::Peer(key) => key,
            other => panic!("{name} is not a peer: {other}"),
        }
    }

    fn locator(&self, name: &str) -> [u8; 32] {
        match self.target(name) {
            RelayTarget::Locator(locator) => locator,
            other => panic!("{name} is not a locator: {other}"),
        }
    }

    fn peer_name(&self, key: &PeerKey) -> &str {
        &self.back[&RelayTarget::Peer(key.clone())]
    }

    /// the item in fixture terms, for comparing against the fields an expected entry names.
    fn described(&self, item: &RelayItem) -> serde_json::Value {
        let text = String::from_utf8(item.payload.clone()).unwrap();
        serde_json::json!({
            "payload": text.trim_end_matches('.'),
            "kind": item.kind,
            "suite": item.suite,
            "slot": item.slot,
            "target": self.back[&item.target],
            "from": self.peer_name(&item.from),
            "handedBy": self.peer_name(&item.handed_by),
            "chargedTo": item.charged_to.as_ref().map(|key| self.peer_name(key)),
            "expiresAt": item.expires_at.get(),
            "receivedAt": item.received_at.get(),
        })
    }

    fn compare(&self, held: &[RelayItem], expect: &[Expected], at: &str) {
        assert_eq!(held.len(), expect.len(), "{at}");
        for (item, expected) in held.iter().zip(expect) {
            let actual = self.described(item);
            for (key, value) in expected {
                assert_eq!(&actual[key], value, "{at}: {key}");
            }
        }
    }

    fn item(&self, put: &FixtureItem) -> RelayItem {
        let mut payload = put.payload.clone().into_bytes();
        payload.resize(payload.len().max(put.pad_to), b'.');
        let mut item = RelayItem::new(
            put.kind.as_deref().unwrap_or(DEFAULT_KIND),
            self.target(&put.target),
            self.peer(put.from.as_deref().unwrap_or("carol")),
            payload,
            millis(put.expires_at),
            self.peer(&put.handed_by),
            millis(put.received_at),
        );
        if let Some(suite) = &put.suite {
            item.suite = suite.clone();
        }
        item.slot = put.slot.clone();
        item.charged_to = put.charged_to.as_deref().map(|name| self.peer(name));
        item
    }
}

/// payload names to the id of the latest put with that text, and the targets put to.
#[derive(Default)]
struct Puts {
    ids: HashMap<String, String>,
    targets: Vec<RelayTarget>,
}

impl Puts {
    fn record(&mut self, put: &FixtureItem, item: &RelayItem) {
        self.ids.insert(put.payload.clone(), item.id.clone());
        if !self.targets.contains(&item.target) {
            self.targets.push(item.target.clone());
        }
    }

    fn id(&self, payload: &str) -> String {
        self.ids
            .get(payload)
            .cloned()
            .unwrap_or_else(|| relay_item_id(DEFAULT_KIND, payload.as_bytes()))
    }

    fn ids(&self, payloads: &[String]) -> Vec<String> {
        payloads.iter().map(|payload| self.id(payload)).collect()
    }
}

pub(crate) async fn run<F, Fut>(fresh: F)
where
    F: Fn() -> Fut,
    Fut: Future<Output = Box<dyn RelayStore>>,
{
    for fixture in fixtures() {
        if let Some(default_policy) = &fixture.default_policy {
            assert_eq!(*default_policy, RelayPolicy::default());
        }
        for vector in &fixture.item_ids {
            let payload = hex::decode(&vector.payload_hex).unwrap();
            assert_eq!(relay_item_id(&vector.kind, &payload), vector.id);
        }
        let names = Names::new(&fixture.peers);
        for case in &fixture.cases {
            run_case(fresh().await.as_ref(), case, &names).await;
        }
    }
    let fixture = fixtures();
    let names = Names::new(&fixture[2].peers);
    let store = fresh().await;
    atomic_slot_operations(store.as_ref(), &names).await;
    admission_caps(fresh().await.as_ref(), &names).await;
}

/// held request copies: 4 live per applicant and app, 200 per target and app, a duplicate
/// acknowledged for its owner and refused for anyone else, and expired copies not counted.
async fn admission_caps(store: &dyn RelayStore, names: &Names) {
    use crate::relay::RelayRefusal;
    let authority = names.peer("carol");
    let (alice, bob) = (names.peer("p1"), names.peer("p2"));
    let policy = RelayPolicy {
        max_items: 1000,
        max_per_peer: 1000,
        max_per_target: 1000,
        max_ttl_ms: 1_000_000,
        ..RelayPolicy::default()
    };
    let item = |payload: String, from: &PeerKey, expires_at: i64, received_at: i64| {
        RelayItem::new(
            "haruspex:admission",
            RelayTarget::Peer(authority.clone()),
            from.clone(),
            payload.into_bytes(),
            millis(expires_at),
            from.clone(),
            millis(received_at),
        )
    };
    let policy = &policy;
    let put = |payload: String, from: &PeerKey, app: &str, expires_at: i64, now: i64| {
        let item = item(payload, from, expires_at, now);
        let app = app.to_owned();
        let from = from.clone();
        async move {
            store
                .put_admission(&item, policy, &app, &from)
                .await
                .unwrap()
        }
    };
    let refused = |reason| RelayPutResult::Refused { reason };
    assert_eq!(
        put("short".into(), &alice, "wall", 2000, 1000).await,
        RelayPutResult::Stored
    );
    for at in 1..4 {
        let result = put(format!("a{at}"), &alice, "wall", 900_000, 1000).await;
        assert_eq!(result, RelayPutResult::Stored);
    }
    assert_eq!(
        put("a1".into(), &alice, "wall", 900_000, 1000).await,
        RelayPutResult::Duplicate
    );
    assert_eq!(
        put("a1".into(), &bob, "wall", 900_000, 1000).await,
        refused(RelayRefusal::BadProof)
    );
    assert_eq!(
        put("a4".into(), &alice, "wall", 900_000, 1000).await,
        refused(RelayRefusal::TooManyFromPeer)
    );
    assert_eq!(
        put("a4".into(), &alice, "door", 900_000, 1000).await,
        RelayPutResult::Stored
    );
    // the short-lived copy has expired: it no longer counts.
    assert_eq!(
        put("a5".into(), &alice, "wall", 900_000, 3000).await,
        RelayPutResult::Stored
    );
    for at in 0..196 {
        let other = PeerKey {
            scheme: crate::identity::foundation::KeyScheme::Ed25519V1,
            public_key: [vec![0xee, at as u8], vec![0; 30]].concat(),
        };
        let result = put(format!("b{at}"), &other, "wall", 900_000, 3000).await;
        assert_eq!(result, RelayPutResult::Stored, "copy {at}");
    }
    assert_eq!(
        put("full".into(), &bob, "wall", 900_000, 3000).await,
        refused(RelayRefusal::TooManyForTarget)
    );
    let held = store
        .for_target(&RelayTarget::Peer(authority.clone()), usize::MAX)
        .await
        .unwrap();
    assert!(held.iter().all(|item| item.kind == "haruspex:admission"));
}

async fn atomic_slot_operations(store: &dyn RelayStore, names: &Names) {
    let locator = names.locator("l2");
    let policy = RelayPolicy {
        max_ttl_ms: 5000,
        ..RelayPolicy::default()
    };
    let item = |payload: &str, received_at| {
        let mut item = RelayItem::new(
            "haruspex:backup",
            RelayTarget::Locator(locator),
            names.peer("carol"),
            payload.as_bytes().to_vec(),
            millis(1_000_000),
            names.peer("p1"),
            millis(received_at),
        );
        item.slot = Some("bundle".to_owned());
        item
    };
    let initial = item("initial", 1000);
    assert_eq!(
        store
            .bind_and_put(
                &initial,
                &VerifiedProof::new(Some(names.peer("w1")), 1),
                &policy,
            )
            .await
            .unwrap(),
        RelayPutResult::Stored
    );
    assert_eq!(
        store
            .retract_slot(
                "haruspex:backup",
                &locator,
                "bundle",
                &names.peer("w2"),
                2,
                millis(1001),
            )
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .slot("haruspex:backup", &locator)
            .await
            .unwrap()
            .unwrap()
            .seq,
        1
    );

    let left = item("left", 1001);
    let right = item("right", 1001);
    let next = VerifiedProof::new(None, 2);
    let (left, right) = tokio::join!(
        store.bind_and_put(&left, &next, &policy),
        store.bind_and_put(&right, &next, &policy),
    );
    let results = [left.unwrap(), right.unwrap()];
    assert_eq!(
        results
            .iter()
            .filter(|result| **result == RelayPutResult::Stored)
            .count(),
        1
    );
    assert_eq!(
        results
            .iter()
            .filter(|result| {
                **result
                    == RelayPutResult::Refused {
                        reason: crate::relay::RelayRefusal::SlotConflict,
                    }
            })
            .count(),
        1
    );

    let retract_seq = 3;
    let expected_write_pub = names.peer("w1");
    let (left, right) = tokio::join!(
        store.retract_slot(
            "haruspex:backup",
            &locator,
            "bundle",
            &expected_write_pub,
            retract_seq,
            millis(2000),
        ),
        store.retract_slot(
            "haruspex:backup",
            &locator,
            "bundle",
            &expected_write_pub,
            retract_seq,
            millis(2000),
        ),
    );
    assert_eq!(left.unwrap() + right.unwrap(), 1);
    assert_eq!(
        store
            .slot("haruspex:backup", &locator)
            .await
            .unwrap()
            .unwrap()
            .seq,
        3
    );
    assert!(store
        .for_target(&RelayTarget::Locator(locator), usize::MAX)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .bind_and_put(
                &item("stale", 2001),
                &VerifiedProof::new(Some(names.peer("w1")), 2),
                &policy,
            )
            .await
            .unwrap(),
        RelayPutResult::Refused {
            reason: crate::relay::RelayRefusal::SlotConflict,
        }
    );
    assert_eq!(store.expire(millis(5999)).await.unwrap(), 0);
    assert_eq!(
        store
            .slot("haruspex:backup", &locator)
            .await
            .unwrap()
            .unwrap()
            .seq,
        3
    );
    assert_eq!(store.expire(millis(6000)).await.unwrap(), 0);
    assert_eq!(
        store
            .slot("haruspex:backup", &locator)
            .await
            .unwrap()
            .unwrap()
            .seq,
        3
    );
    assert_eq!(store.expire(millis(6001)).await.unwrap(), 0);
    assert!(store
        .slot("haruspex:backup", &locator)
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        store
            .bind_and_put(
                &item("new-retention", 6002),
                &VerifiedProof::new(Some(names.peer("w2")), 1),
                &policy,
            )
            .await
            .unwrap(),
        RelayPutResult::Stored
    );
}

async fn run_case(store: &dyn RelayStore, case: &Case, names: &Names) {
    let mut puts = Puts::default();
    let policy = case.store_policy();
    for (index, step) in case.steps.iter().enumerate() {
        let at = format!("{}: step {index}", case.name);
        match step {
            Step::Put { put, expect } => {
                let item = names.item(put);
                puts.record(put, &item);
                let result = store.put(&item, &policy).await.unwrap();
                assert_eq!(result, *expect, "{at}");
            }
            Step::BindAndPut {
                bind_and_put,
                proof,
                expect,
            } => {
                let item = names.item(bind_and_put);
                puts.record(bind_and_put, &item);
                let proof = VerifiedProof::new(
                    proof.write_pub.as_deref().map(|name| names.peer(name)),
                    proof.seq,
                );
                let result = store.bind_and_put(&item, &proof, &policy).await.unwrap();
                assert_eq!(result, *expect, "{at}");
            }
            Step::ForTarget {
                for_target,
                limit,
                expect,
            } => {
                let held = store
                    .for_target(&names.target(for_target), *limit)
                    .await
                    .unwrap();
                names.compare(&held, expect, &at);
            }
            Step::OfKinds {
                of_kinds,
                limit,
                expect,
            } => {
                let kinds: Vec<&str> = of_kinds.iter().map(String::as_str).collect();
                let held = store.of_kinds(&kinds, *limit).await.unwrap();
                names.compare(&held, expect, &at);
            }
            Step::Get { get, ids, expect } => {
                let held = store.get(&names.target(get), &puts.ids(ids)).await.unwrap();
                names.compare(&held, expect, &at);
            }
            Step::List {
                list,
                after,
                limit,
                expect,
            } => {
                let after = after.as_deref().map(|payload| puts.id(payload));
                let held = store
                    .list(&names.target(list), after.as_deref(), *limit)
                    .await
                    .unwrap();
                names.compare(&held, expect, &at);
            }
            Step::Remove { remove, target } => {
                let ids = puts.ids(remove);
                let targets = match target {
                    Some(name) => vec![names.target(name)],
                    None => puts.targets.clone(),
                };
                for target in &targets {
                    store.remove(target, &ids).await.unwrap();
                }
            }
            Step::Retract {
                retract,
                handed_by,
                expect,
            } => {
                let count = store
                    .retract(&names.peer(handed_by), &puts.ids(retract))
                    .await
                    .unwrap();
                assert_eq!(count, *expect, "{at}");
            }
            Step::Purge {
                purge,
                handed_by,
                expect,
            } => {
                let target = names.target(purge);
                let scope = match handed_by {
                    Some(name) => PurgeScope::HandedBy {
                        target,
                        peer: names.peer(name),
                    },
                    None => PurgeScope::Target(target),
                };
                assert_eq!(store.purge(scope).await.unwrap(), *expect, "{at}");
            }
            Step::Forget {
                forget,
                kinds,
                expect,
            } => {
                let kinds: Vec<&str> = kinds.iter().map(String::as_str).collect();
                let removed = store.forget(&names.peer(forget), &kinds).await.unwrap();
                assert_eq!(removed, *expect, "{at}");
            }
            Step::Forgotten { forgotten, expect } => {
                let seen = store.forgotten(&names.peer(forgotten)).await.unwrap();
                assert_eq!(seen, *expect, "{at}");
            }
            Step::Slot { slot, kind, expect } => {
                let locator = names.locator(slot);
                let binding = store.slot(kind, &locator).await.unwrap();
                let expected = expect.as_ref().map(|binding| SlotBinding {
                    kind: kind.clone(),
                    locator,
                    write_pub: names.peer(&binding.write_pub),
                    seq: binding.seq,
                    updated_at: millis(binding.updated_at),
                });
                assert_eq!(binding, expected, "{at}");
            }
            Step::Expire { expire, expect } => {
                let count = store.expire(millis(*expire)).await.unwrap();
                assert_eq!(count, *expect, "{at}");
            }
        }
    }
}
