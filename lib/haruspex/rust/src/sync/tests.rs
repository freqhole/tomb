use serde::Deserialize;
use serde_json::Value;

use super::hlc::{encode_hlc, parse_hlc, receive, tick, Hlc};
use super::merge::{merge_record, MergeResult, SyncRecord};
use super::messages::{SummaryItem, SYNC_MESSAGE_KINDS};
use super::notices::{decide_notices, SyncNotice};
use super::summary::diff_summary;
use crate::protocol::{decode_with_registry, encode_with_registry, RegisteredMessage};

#[derive(Deserialize)]
struct Tick {
    local: Hlc,
    now: u64,
    result: Hlc,
}

#[derive(Deserialize)]
struct Receive {
    #[serde(flatten)]
    tick: Tick,
    remote: Hlc,
}

#[derive(Deserialize)]
struct HlcFixture {
    tick: Vec<Tick>,
    receive: Vec<Receive>,
    ordered: Vec<String>,
}

#[test]
fn shared_clock_vectors() {
    let fixture: HlcFixture =
        serde_json::from_str(include_str!("../../fixtures/devices/sync/hlc.json")).unwrap();
    for row in fixture.tick {
        assert_eq!(tick(&row.local, row.now), Some(row.result));
    }
    for row in fixture.receive {
        assert_eq!(
            receive(&row.tick.local, &row.remote, row.tick.now),
            Some(row.tick.result)
        );
    }
    let clocks: Vec<_> = fixture
        .ordered
        .iter()
        .map(|text| parse_hlc(text).unwrap())
        .collect();
    assert!(clocks.windows(2).all(|pair| pair[0] < pair[1]));
    for (text, clock) in fixture.ordered.iter().zip(clocks) {
        assert_eq!(encode_hlc(&clock).as_ref(), Some(text));
    }
}

#[derive(Deserialize)]
struct MergeCase {
    name: String,
    now: u64,
    local: Option<SyncRecord>,
    remote: Value,
    action: String,
    changes: Option<Value>,
    ahead: Option<u64>,
    notices: Option<Vec<SyncNotice>>,
}

#[test]
fn shared_merge_vectors() {
    let rows: Vec<MergeCase> =
        serde_json::from_str(include_str!("../../fixtures/devices/sync/merge.json")).unwrap();
    for row in rows {
        let result = serde_json::from_value(row.remote)
            .map_or(MergeResult::Ignore { ahead: None }, |remote| {
                merge_record(row.local.as_ref(), &remote, row.now)
            });
        let (action, record, ahead) = match result {
            MergeResult::Keep => ("keep", None, None),
            MergeResult::Ignore { ahead } => ("ignore", None, ahead),
            MergeResult::Take(record) => ("take", Some(record), None),
            MergeResult::Merge(record)
            | MergeResult::Restamp(record)
            | MergeResult::Labels { record, .. } => ("merge", Some(record), None),
        };
        assert_eq!(action, row.action, "{}", row.name);
        assert_eq!(ahead, row.ahead, "{}", row.name);
        if let Some(notices) = row.notices {
            assert_eq!(
                decide_notices(row.local.as_ref(), record.as_ref().unwrap(), row.now),
                notices
            );
        }
        if let Some(changes) = row.changes {
            let actual = serde_json::to_value(record.unwrap().record).unwrap();
            for (key, expected) in changes.as_object().unwrap() {
                assert_eq!(&actual[key], expected, "{}: {key}", row.name);
            }
        }
    }
}

#[test]
fn shared_wire_vectors() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../fixtures/devices/sync/wire.json")).unwrap();
    for row in fixture["valid"].as_array().unwrap() {
        let decoded = decode_with_registry(row.clone(), SYNC_MESSAGE_KINDS).unwrap();
        assert_eq!(
            encode_with_registry(&decoded, SYNC_MESSAGE_KINDS).unwrap(),
            *row
        );
    }
    for row in fixture["invalid"].as_array().unwrap() {
        assert!(decode_with_registry(row.clone(), SYNC_MESSAGE_KINDS).is_err());
    }
    for row in fixture["future"].as_array().unwrap() {
        assert!(matches!(
            decode_with_registry(row.clone(), SYNC_MESSAGE_KINDS).unwrap(),
            RegisteredMessage::Unsupported(_)
        ));
    }
}

#[test]
fn shared_summary_diff() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../fixtures/devices/sync/wire.json")).unwrap();
    let diff = &fixture["diff"];
    let items = |key: &str| serde_json::from_value::<Vec<SummaryItem>>(diff[key].clone()).unwrap();
    let (send, want) = diff_summary(&items("local"), &items("remote"));
    assert_eq!(serde_json::to_value(send).unwrap(), diff["send"]);
    assert_eq!(serde_json::to_value(want).unwrap(), diff["want"]);
}

#[test]
fn records_enforce_count_and_utf8_frame_size() {
    let message = |records: Vec<Value>| {
        serde_json::json!({
            "type": "haruspex:sync-records", "v": 1, "records": records,
        })
    };
    let decode = |value| decode_with_registry(value, SYNC_MESSAGE_KINDS);
    assert!(decode(message(vec![Value::Null; 200])).is_ok());
    assert!(decode(message(vec![Value::Null; 201])).is_err());
    let overhead = serde_json::to_vec(&message(vec![Value::String(String::new())]))
        .unwrap()
        .len();
    let budget = 256 * 1024 - overhead;
    let mut exact = "\u{e9}".repeat(budget / 2);
    if !budget.is_multiple_of(2) {
        exact.push('x');
    }
    assert!(decode(message(vec![Value::String(exact.clone())])).is_ok());
    exact.push('x');
    assert!(decode(message(vec![Value::String(exact)])).is_err());
}

const ORIGIN: &str = "ed25519-v1:8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c";

#[test]
fn newer_ignore_wins_over_an_expiry_with_a_later_clock() {
    let marker = |updated_at: u64, wall: u64, deleted_at: Option<u64>| -> SyncRecord {
        serde_json::from_value(serde_json::json!({
            "kind": "ignored_identity",
            "record": {
                "id": ORIGIN, "v": 1, "rev": 1, "updated_at": updated_at, "deleted_at": deleted_at,
                "hlc": format!("{wall:016}:0000000000000000:{ORIGIN}"), "origin": ORIGIN,
            },
        }))
        .unwrap()
    };
    let old = marker(1000, 1000, None);
    let ignored = marker(2000, 2000, None);
    let expired = marker(1000, 3000, Some(3000));
    assert_eq!(
        merge_record(Some(&old), &expired, 3000),
        MergeResult::Take(expired.clone())
    );
    assert_eq!(
        merge_record(Some(&ignored), &expired, 3000),
        MergeResult::Restamp(ignored.clone())
    );
    assert_eq!(
        merge_record(Some(&expired), &ignored, 3000),
        MergeResult::Restamp(ignored)
    );
}

fn edge(wall: u64, tags: &[String], alias: Option<&str>) -> SyncRecord {
    serde_json::from_value(serde_json::json!({
        "kind": "friend_edge",
        "record": {
            "id": "edge-0", "v": 1, "rev": 1, "updated_at": wall, "deleted_at": null,
            "hlc": format!("{wall:016}:0000000000000000:{ORIGIN}"), "origin": ORIGIN,
            "peer_key": "ed25519-v1:f0826b2c31f5b67b0ee73fb040548cd34bce4ac660973063c8243d175e34940d",
            "peer_key_status": "resolved", "status": "accepted", "direction": "outbound",
            "alias": alias, "tags": tags, "created_at": 1700000000000u64,
        },
    }))
    .unwrap()
}

fn edited(base: &SyncRecord, mut next: SyncRecord) -> SyncRecord {
    super::labels::stamp(Some(&base.record), &mut next.record);
    next
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|tag| (*tag).to_owned()).collect()
}

fn labels(result: &MergeResult) -> (Value, Value) {
    let (MergeResult::Take(record)
    | MergeResult::Merge(record)
    | MergeResult::Labels { record, .. }) = result
    else {
        panic!("expected a record, got {result:?}");
    };
    (
        record.record.fields["tags"].clone(),
        record.record.fields["alias"].clone(),
    )
}

#[test]
fn friend_labels_merge_per_tag_and_alias() {
    let base = edge(1700000000000, &names(&["old band"]), None);
    let mine = edited(
        &base,
        edge(1700000001000, &names(&["old band", "work"]), Some("fritz")),
    );
    let theirs = edited(&base, edge(1700000002000, &names(&["school"]), None));
    let expected = (
        serde_json::json!(["school", "work"]),
        serde_json::json!("fritz"),
    );
    let result = merge_record(Some(&mine), &theirs, 1700000003000);
    assert!(matches!(
        result,
        MergeResult::Labels {
            restamp: true,
            dropped: 0,
            ..
        }
    ));
    assert_eq!(labels(&result), expected);
    let result = merge_record(Some(&theirs), &mine, 1700000003000);
    assert!(matches!(result, MergeResult::Labels { restamp: false, .. }));
    assert_eq!(labels(&result), expected);
}

#[test]
fn friend_labels_without_clocks_read_as_the_whole_list() {
    let mine = edited(
        &edge(1700000000000, &[], None),
        edge(1700000001000, &names(&["work"]), None),
    );
    let result = merge_record(
        Some(&mine),
        &edge(1700000002000, &names(&["school"]), None),
        1700000003000,
    );
    assert!(matches!(result, MergeResult::Take(_)));
    assert_eq!(labels(&result).0, serde_json::json!(["school"]));
}

#[test]
fn friend_labels_past_the_bound_keep_the_newer_side_first_and_count_the_rest() {
    let named = |prefix: &str| (0..10).map(|n| format!("{prefix} {n}")).collect::<Vec<_>>();
    let base = edge(1700000000000, &[], None);
    let mine = edited(&base, edge(1700000001000, &named("mine"), None));
    let theirs = edited(&base, edge(1700000002000, &named("theirs"), None));
    let result = merge_record(Some(&mine), &theirs, 1700000003000);
    assert!(matches!(
        result,
        MergeResult::Labels {
            restamp: true,
            dropped: 4,
            ..
        }
    ));
    let mut kept = named("theirs");
    kept.extend(named("mine").into_iter().take(6));
    assert_eq!(labels(&result).0, serde_json::json!(kept));
}
