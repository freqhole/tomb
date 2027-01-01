//! the committer rules of contracts 6.6 as shared scenarios: lazy rotation (R2) and the re-key
//! to the current suite, the tie-break of concurrent commits (R3), resync (R5), takeover of a
//! silent committer (R1), and ticket expiry. every lifetime and wait is the scenario's `now`.
//!
//! assumption: pending a decision on chat ordering (HP-1): these pin the rules as written, not as checked.

use super::*;
use crate::seal::manager::Effects;
use crate::seal::model::hex;

const MINUTE: u64 = 60_000;

/// `small_options` with `patch`'s top-level fields.
fn options(patch: Value) -> Value {
    let mut options = small_options();
    for (key, value) in patch.as_object().unwrap() {
        options[key] = value.clone();
    }
    options
}

fn rotating() -> Value {
    options(json!({ "rotation": { "update_every_ms": 10 * MINUTE } }))
}

fn epoch(world: &mut World, device: &str) -> Value {
    world.snapshot(device)["threads"][0]["epoch"].clone()
}

fn state_book(effects: &Value) -> Value {
    let bytes = base64url_decode(effects["state"].as_str().unwrap()).unwrap();
    let json_len = u32::from_be_bytes(bytes[1..5].try_into().unwrap()) as usize;
    serde_json::from_slice(&bytes[5..5 + json_len]).unwrap()
}

fn world_with_remote_add_sibling(
    name: &'static str,
    a1_options: Value,
) -> (World, Value, [u8; 32], [u8; 32]) {
    let mut world = World::new(
        name,
        &[("a1", "alice", a1_options), ("b1", "bob", small_options())],
    );
    world.introduce();
    let started = world.send("a1", "bob", "shared state");
    let welcome = list(&started, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "welcome")
        .unwrap();
    let welcome_bytes = base64url_decode(welcome["payload"].as_str().unwrap()).unwrap();
    let base_state = *Envelope::from_bytes(&welcome_bytes)
        .unwrap()
        .state_ids
        .last()
        .unwrap();
    world.deliver("b1");

    let b2_seed = [77; 32];
    let b2_config = json!({
        "me": {
            "seed": base64url_encode(&b2_seed),
            "identity": "bob",
        },
        "options": small_options(),
    });
    let b2_seal = build(&b2_config, None);
    let b2 = b2_seal.device_ref().device.clone();
    world.seals.insert("b2".into(), b2_seal);
    world.configs.insert("b2".into(), b2_config);
    world.keys.insert("b2".into(), ("bob".into(), b2.clone()));
    world.allowed.get_mut("bob").unwrap().insert(b2.clone());
    world.tick("b2");
    world.on_devices("b1", "bob");
    let adding = world.on_tickets("b1", "b2");
    let remote_put = list(&adding, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "commit")
        .unwrap()
        .clone();
    let remote_bytes = base64url_decode(remote_put["payload"].as_str().unwrap()).unwrap();
    let remote = Envelope::from_bytes(&remote_bytes).unwrap();
    assert_eq!(remote.state_ids, [base_state]);
    let remote_id = *blake3::hash(&remote.body).as_bytes();

    (world, remote_put, base_state, remote_id)
}

fn world_with_remote_self_update_sibling(
    name: &'static str,
    a1_options: Value,
) -> (World, Value, [u8; 32], [u8; 32]) {
    let b1_options = options(json!({ "rotation": { "update_every_ms": 1 } }));
    let mut world = World::new(
        name,
        &[("a1", "alice", a1_options), ("b1", "bob", b1_options)],
    );
    world.introduce();
    let started = world.send("a1", "bob", "shared state");
    let welcome = list(&started, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "welcome")
        .unwrap();
    let welcome_bytes = base64url_decode(welcome["payload"].as_str().unwrap()).unwrap();
    let base_state = *Envelope::from_bytes(&welcome_bytes)
        .unwrap()
        .state_ids
        .last()
        .unwrap();
    world.deliver("b1");

    let update = world.tick("b1");
    let remote_put = list(&update, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "commit")
        .unwrap()
        .clone();
    let remote_bytes = base64url_decode(remote_put["payload"].as_str().unwrap()).unwrap();
    let remote = Envelope::from_bytes(&remote_bytes).unwrap();
    assert_eq!(remote.state_ids, [base_state]);
    let remote_id = *blake3::hash(&remote.body).as_bytes();

    (world, remote_put, base_state, remote_id)
}

#[test]
fn revert_records_expire_by_injected_time_and_effects_debug_redacts_state() {
    let short_revert = options(json!({ "intents": { "revert_ms": 100 } }));
    let mut world = World::new(
        "revert-record-expiry",
        &[
            ("a1", "alice", short_revert),
            ("b1", "bob", small_options()),
        ],
    );
    world.introduce();
    let created = world.send("a1", "bob", "record");
    let before = state_book(&created);
    let snapshot = world.snapshot("a1");
    let thread = snapshot["threads"][0]["thread"].as_str().unwrap();
    assert_eq!(
        before["threads"][thread]["records"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    world.wait(101);
    let expired = world.tick("a1");
    let after = state_book(&expired);
    assert!(after["threads"][thread]["records"]
        .as_array()
        .unwrap()
        .is_empty());

    let debug = format!(
        "{:?}",
        Effects {
            state: Some(vec![0xa5; 32]),
            ..Effects::default()
        }
    );
    assert!(debug.contains("[redacted; 32 bytes]"));
    assert!(!debug.contains("165"));
    world.finish();
}

#[test]
fn second_commit_names_the_first_commit_state() {
    let mut world = World::new(
        "commit-parent-state-id",
        &[("a1", "alice", rotating()), ("b1", "bob", rotating())],
    );
    world.introduce();
    let started = world.send("a1", "bob", "first message");
    let welcome = list(&started, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "welcome")
        .unwrap();
    let welcome_bytes = base64url_decode(welcome["payload"].as_str().unwrap()).unwrap();
    let welcome = Envelope::from_bytes(&welcome_bytes).unwrap();
    let first_state = *welcome.state_ids.last().unwrap();
    world.deliver("b1");

    world.wait(11 * MINUTE);
    let second = world.tick("a1");
    let commit = list(&second, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "commit")
        .unwrap();
    let commit_bytes = base64url_decode(commit["payload"].as_str().unwrap()).unwrap();
    let commit = Envelope::from_bytes(&commit_bytes).unwrap();
    assert_eq!(commit.state_ids, [first_state]);
    world.finish();
}

#[test]
fn failed_smaller_sibling_restores_the_reverted_state_and_blocks_sealing() {
    let quick_rotation = options(json!({ "rotation": { "update_every_ms": 1 } }));
    let (mut world, remote_put, _, remote_id) =
        world_with_remote_add_sibling("failed-sibling-rollback", quick_rotation);

    let mut winning_own = None;
    for _ in 0..64 {
        let staged = world.tick("a1");
        let put = list(&staged, "put").first().unwrap().clone();
        let bytes = base64url_decode(put["payload"].as_str().unwrap()).unwrap();
        let envelope = Envelope::from_bytes(&bytes).unwrap();
        if *blake3::hash(&envelope.body).as_bytes() > remote_id {
            world.ack("a1", &put["out"]);
            winning_own = Some(put);
            break;
        }
        world.refuse_not_allowed("a1", &put);
        world.wait(2);
    }
    assert!(winning_own.is_some(), "a larger local sibling is available");
    let lost_message = world.send("a1", "bob", "sent on the losing branch");
    assert_eq!(
        list(&lost_message, "put")
            .iter()
            .filter(|put| envelope_kind(&put["payload"]) == "application")
            .count(),
        1
    );
    let remote_item = world.held(&remote_put);
    let b2 = world.keys["b2"].1.clone();
    let mut restricted = world.allowed_json();
    restricted["bob"] = json!(world.allowed["bob"]
        .iter()
        .filter(|device| *device != &b2)
        .cloned()
        .collect::<Vec<_>>());
    let failed = world.call(
        "a1",
        "on_items",
        json!({ "items": [remote_item], "allowed": restricted }),
    );
    assert_eq!(epoch(&mut world, "a1"), json!(1));
    assert_eq!(world.snapshot("a1")["threads"][0]["behind"], true);
    assert!(list(&failed, "taken").is_empty());
    assert!(codes(&world.send("a1", "bob", "blocked")).contains(&"behind".to_string()));

    let caught_up = world.on_devices("a1", "bob");
    assert_eq!(list(&caught_up, "taken").len(), 1);
    let resent = list(&caught_up, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "application")
        .expect("the message from the discarded branch is sealed again");
    let resent_envelope =
        Envelope::from_bytes(&base64url_decode(resent["payload"].as_str().unwrap()).unwrap())
            .unwrap();
    assert_eq!(resent_envelope.state_ids, [remote_id]);
    assert_eq!(epoch(&mut world, "a1"), json!(2));
    assert_eq!(world.snapshot("a1")["threads"][0]["behind"], false);
    let after_revert = world.send("a1", "bob", "on the winning state");
    let application = list(&after_revert, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "application")
        .unwrap();
    let bytes = base64url_decode(application["payload"].as_str().unwrap()).unwrap();
    let envelope = Envelope::from_bytes(&bytes).unwrap();
    assert_eq!(envelope.state_ids, [remote_id]);
    world.finish();
}

#[test]
fn rejected_sibling_is_processed_when_the_own_intent_fails() {
    let quick_rotation = options(json!({ "rotation": { "update_every_ms": 1 } }));
    let (mut world, _remote_put, _, remote_id) =
        world_with_remote_add_sibling("rejected-branch-intent-failure", quick_rotation);

    let mut local_out = None;
    for _ in 0..64 {
        let staged = world.tick("a1");
        let put = list(&staged, "put")
            .iter()
            .find(|put| envelope_kind(&put["payload"]) == "commit")
            .unwrap()
            .clone();
        let bytes = base64url_decode(put["payload"].as_str().unwrap()).unwrap();
        let local = Envelope::from_bytes(&bytes).unwrap();
        if *blake3::hash(&local.body).as_bytes() < remote_id {
            local_out = Some(put);
            break;
        }
        world.refuse_not_allowed("a1", &put);
        world.wait(2);
    }
    let local_out = local_out.expect("a smaller local sibling is available");
    let rejected = world.deliver("a1");
    assert_eq!(list(&rejected, "taken").len(), 1);
    let rejected_book = state_book(&rejected);
    let snapshot = world.snapshot("a1");
    let thread = snapshot["threads"][0]["thread"].as_str().unwrap();
    assert_eq!(
        rejected_book["threads"][thread]["rejected"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "the incoming sibling is retained while the local intent is staged"
    );
    assert_eq!(epoch(&mut world, "a1"), json!(1));
    world.on_devices("a1", "bob");

    let failed = world.refuse_not_allowed("a1", &local_out);
    assert!(codes(&failed).contains(&"commit_failed".to_string()));
    assert_eq!(
        epoch(&mut world, "a1"),
        json!(2),
        "the failed intent processes the commit it rejected"
    );
    assert_eq!(world.snapshot("a1")["intents"], 0);
    assert_eq!(world.snapshot("a1")["threads"][0]["behind"], false);
    world.finish();
}

#[test]
fn expired_revert_record_with_a_smaller_sibling_resyncs() {
    let options = options(json!({
        "rotation": { "update_every_ms": 10 * MINUTE },
        "intents": { "revert_ms": 100 },
    }));
    let (mut world, _remote_put, base_state, remote_id) =
        world_with_remote_add_sibling("expired-sibling-resync", options);

    let mut local_out = None;
    for _ in 0..64 {
        world.wait(11 * MINUTE);
        let staged = world.tick("a1");
        let put = list(&staged, "put")
            .iter()
            .find(|put| envelope_kind(&put["payload"]) == "commit")
            .unwrap()
            .clone();
        let bytes = base64url_decode(put["payload"].as_str().unwrap()).unwrap();
        let local = Envelope::from_bytes(&bytes).unwrap();
        if *blake3::hash(&local.body).as_bytes() > remote_id {
            world.ack("a1", &put["out"]);
            local_out = Some(put);
            break;
        }
        world.refuse_not_allowed("a1", &put);
    }
    assert!(local_out.is_some(), "a larger local sibling is available");
    world.wait(101);
    let expired = world.tick("a1");

    let before = state_book(&expired);
    let snapshot = world.snapshot("a1");
    let thread = snapshot["threads"][0]["thread"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(before["threads"][&thread]["expired_ids"]
        .as_array()
        .unwrap()
        .contains(&json!(hex(&base_state))));
    assert!(!before["threads"][&thread]["lineage"]
        .as_array()
        .unwrap()
        .contains(&json!(hex(&base_state))));

    let resynced = world.deliver("a1");
    assert_eq!(list(&resynced, "taken").len(), 1);
    assert_eq!(notices(&resynced, "thread_state")[0]["state"], "resync");
    assert!(world.snapshot("a1")["threads"][0]["archived"]
        .as_bool()
        .unwrap());
    world.finish();
}

#[test]
fn three_commit_branch_reverts_to_a_smaller_sibling_and_converges() {
    let options = options(json!({
        "rotation": { "update_every_ms": 10 * MINUTE },
        "retention_epochs": 3,
    }));
    let (mut world, remote_put, base_state, remote_id) =
        world_with_remote_self_update_sibling("past-horizon-converges", options);

    let mut local_commits = 0;
    let mut third_merge = None;
    let mut first_candidates = Vec::new();
    for _ in 0..64 {
        world.wait(11 * MINUTE);
        let staged = world.tick("a1");
        let put = list(&staged, "put")
            .iter()
            .find(|put| envelope_kind(&put["payload"]) == "commit")
            .unwrap()
            .clone();
        let bytes = base64url_decode(put["payload"].as_str().unwrap()).unwrap();
        let local = Envelope::from_bytes(&bytes).unwrap();
        if local_commits == 0 {
            first_candidates.push(hex(&blake3::hash(&local.body).as_bytes()[..4]));
        }
        if local_commits == 0 && *blake3::hash(&local.body).as_bytes() <= remote_id {
            world.refuse_not_allowed("a1", &put);
            continue;
        }
        let merged = world.ack("a1", &put["out"]);
        local_commits += 1;
        if local_commits == 3 {
            third_merge = Some(merged);
            break;
        }
    }
    assert_eq!(
        local_commits, 3,
        "three local commits are merged; first candidates: {first_candidates:?}"
    );
    world.wait(11 * MINUTE);
    let pending = world.tick("a1");
    assert_eq!(
        list(&pending, "put")
            .iter()
            .filter(|put| envelope_kind(&put["payload"]) == "commit")
            .count(),
        1,
        "a fourth own commit is pending when the stale sibling arrives"
    );
    let state = world.snapshot("a1");
    let book = state_book(third_merge.as_ref().unwrap());
    let thread = state["threads"][0]["thread"].as_str().unwrap();
    assert_eq!(
        book["threads"][thread]["records"].as_array().unwrap().len(),
        3
    );
    assert!(
        book["threads"][thread]["lineage"]
            .as_array()
            .unwrap()
            .contains(&json!(hex(&base_state))),
        "the oldest ancestor is still inside the three-epoch revert horizon"
    );

    let caught_up = world.deliver("a1");
    assert_eq!(
        list(&caught_up, "taken").len(),
        1,
        "errors={:?}; epoch={}; behind={}",
        codes(&caught_up),
        epoch(&mut world, "a1"),
        world.snapshot("a1")["threads"][0]["behind"],
    );
    assert_eq!(epoch(&mut world, "a1"), json!(2));
    assert_eq!(world.snapshot("a1")["intents"], 1);
    world.ack("b1", &remote_put["out"]);
    assert_eq!(epoch(&mut world, "b1"), json!(2));

    world.wait(10_000);
    let rebuilt = world.tick("a1");
    let rebuilt_put = list(&rebuilt, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "commit")
        .unwrap()
        .clone();
    let rebuilt_bytes = base64url_decode(rebuilt_put["payload"].as_str().unwrap()).unwrap();
    let rebuilt_envelope = Envelope::from_bytes(&rebuilt_bytes).unwrap();
    assert_eq!(rebuilt_envelope.state_ids, [remote_id]);
    let rebuilt_id = *blake3::hash(&rebuilt_envelope.body).as_bytes();
    world.ack("a1", &rebuilt_put["out"]);

    let sent = world.send("a1", "bob", "after the deep revert");
    let app = list(&sent, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "application")
        .unwrap();
    let app_bytes = base64url_decode(app["payload"].as_str().unwrap()).unwrap();
    let app_envelope = Envelope::from_bytes(&app_bytes).unwrap();
    assert_eq!(app_envelope.state_ids, [rebuilt_id]);
    let received = world.deliver("b1");
    assert_eq!(
        texts(&received),
        ["after the deep revert"],
        "send={:?}; deliveries={:?}; receive errors={:?}; receive taken={:?}; b1={:?}",
        codes(&sent),
        list(&received, "deliver"),
        codes(&received),
        list(&received, "taken"),
        world.snapshot("b1"),
    );
    world.send("b1", "alice", "reply on the winning state");
    assert_eq!(texts(&world.deliver("a1")), ["reply on the winning state"]);
    world.finish();
}

#[test]
fn a_new_devices_message_waits_for_the_device_log() {
    let mut world = World::new(
        "device-log-wait",
        &[
            ("a1", "alice", small_options()),
            ("a2", "alice", small_options()),
            ("b1", "bob", small_options()),
        ],
    );
    world.introduce();
    let a2 = world.keys["a2"].1.clone();
    world.allowed.get_mut("alice").unwrap().remove(&a2);
    world.on_devices("b1", "alice");
    world.allowed.get_mut("alice").unwrap().insert(a2);

    world.send("a2", "bob", "before the log");
    let waiting = world.deliver("b1");
    assert!(list(&waiting, "taken").is_empty());
    assert!(texts(&waiting).is_empty());

    let caught_up = world.on_devices("b1", "alice");
    assert_eq!(texts(&caught_up), ["before the log"]);
    assert_eq!(list(&caught_up, "taken").len(), 2);
    assert!(texts(&world.on_devices("b1", "alice")).is_empty());
    world.finish();
}

#[test]
fn an_existing_threads_message_waits_for_the_device_log() {
    let mut world = World::new(
        "message-log-wait",
        &[
            ("a1", "alice", small_options()),
            ("a2", "alice", small_options()),
            ("b1", "bob", small_options()),
        ],
    );
    world.introduce();
    world.send("a1", "bob", "start");
    world.deliver("a2");
    world.deliver("b1");
    let a2 = world.keys["a2"].1.clone();
    world.allowed.get_mut("alice").unwrap().remove(&a2);
    world.on_devices("b1", "alice");
    world.allowed.get_mut("alice").unwrap().insert(a2);

    world.send("a2", "bob", "waiting");
    let waiting = world.deliver_from("b1", Some("a2"));
    assert!(list(&waiting, "taken").is_empty());
    assert!(texts(&waiting).is_empty());
    let caught_up = world.on_devices("b1", "alice");
    assert_eq!(texts(&caught_up), ["waiting"]);
    assert_eq!(list(&caught_up, "taken").len(), 1);
    world.finish();
}

#[test]
fn a_commit_adding_an_unseen_device_waits_for_the_log() {
    let mut world = World::new(
        "commit-log-wait",
        &[
            ("a1", "alice", small_options()),
            ("a2", "alice", small_options()),
            ("b1", "bob", small_options()),
        ],
    );
    let a2 = world.keys["a2"].1.clone();
    world.allowed.get_mut("alice").unwrap().remove(&a2);
    for device in ["a1", "a2", "b1"] {
        world.tick(device);
    }
    for device in ["a1", "b1"] {
        world.on_devices(device, "alice");
        world.on_devices(device, "bob");
    }
    world.on_tickets("a1", "b1");
    world.on_tickets("b1", "a1");
    world.send("a1", "bob", "start");
    world.deliver("b1");
    let before = epoch(&mut world, "b1");

    world.allowed.get_mut("alice").unwrap().insert(a2);
    world.on_devices("a1", "alice");
    let added = world.on_tickets("a1", "a2");
    assert_eq!(
        puts(&world, &added),
        pairs(&[("commit", "b1"), ("welcome", "a2")])
    );
    let waiting = world.deliver("b1");
    assert!(list(&waiting, "taken").is_empty());
    assert_eq!(epoch(&mut world, "b1"), before);

    let caught_up = world.on_devices("b1", "alice");
    assert_eq!(list(&caught_up, "taken").len(), 1);
    assert_eq!(
        epoch(&mut world, "b1").as_u64().unwrap(),
        before.as_u64().unwrap() + 1
    );
    world.finish();
}

#[test]
fn a_thread_rotates_its_keys_lazily() {
    let mut world = World::new(
        "rotation",
        &[("a1", "alice", rotating()), ("b1", "bob", rotating())],
    );
    world.introduce();
    world.send("a1", "bob", "before");
    world.deliver("b1");
    let early = world.tick("a1");
    assert!(list(&early, "put").is_empty(), "not due yet");

    world.wait(11 * MINUTE);
    let update = world.tick("a1");
    assert_eq!(puts(&world, &update), pairs(&[("commit", "b1")]));
    assert!(notices(&update, "rotated").is_empty(), "staged, not merged");
    assert_eq!(world.snapshot("a1")["intents"], 1);
    let acknowledged = world.ack("a1", &list(&update, "put")[0]["out"]);
    assert_eq!(notices(&acknowledged, "rotated").len(), 1);
    let held = world.deliver("b1");
    assert_eq!(
        list(&held, "taken").len(),
        1,
        "a lone direct commit merges at once"
    );
    let merged = world.tick("a1");
    assert!(notices(&merged, "rotated").is_empty());
    assert_eq!(epoch(&mut world, "a1"), epoch(&mut world, "b1"));
    assert_eq!(world.snapshot("a1")["intents"], 0);

    world.send("b1", "alice", "after");
    assert_eq!(texts(&world.deliver("a1")), ["after"]);
    world.finish();
}

#[test]
fn a_downgraded_thread_is_rekeyed_to_the_current_suite() {
    let pq = options(json!({
        "current_suite": "mls-pq-1",
        "tickets": { "suites": ["mls-pq-1", "mls-1"], "per_suite": 1, "last_resort": 1, "refill_below": 1 },
    }));
    let mut world = World::new("rekey", &[("a1", "alice", pq.clone()), ("b1", "bob", pq)]);
    for device in ["a1", "b1"] {
        world.tick(device);
    }
    for device in ["a1", "b1"] {
        world.on_devices(device, "alice");
        world.on_devices(device, "bob");
    }
    world.on_tickets("b1", "a1");
    // a1 first sees only b1's classical tickets: the thread falls back to mls-1
    world.issue("b1", "a1");
    let full = world.bundles["b1"].clone();
    let mut classical = full.clone();
    classical["tickets"] = json!(full["tickets"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|ticket| ticket["suite"] == "mls-1")
        .cloned()
        .collect::<Vec<_>>());
    world.bundles.insert("b1".into(), classical);
    world.take_tickets("a1", "b1");
    let sent = world.send("a1", "bob", "classical");
    assert_eq!(notices(&sent, "suite_downgraded").len(), 1);
    world.deliver("b1");

    let waiting = world.tick("a1");
    assert_eq!(
        list(&waiting, "ask"),
        &vec![json!({ "type": "tickets", "device": world.keys["b1"].1 })],
        "no post-quantum ticket of b1 yet"
    );
    world.bundles.insert("b1".into(), full);
    world.take_tickets("a1", "b1");
    let rekeyed = world.tick("a1");
    assert_eq!(
        puts(&world, &rekeyed),
        pairs(&[
            ("application", "b1"),
            ("welcome", "b1"),
            ("application", "b1"),
        ])
    );
    assert_eq!(notices(&rekeyed, "thread_ready")[0]["suite"], "mls-pq-1");
    assert_eq!(notices(&rekeyed, "thread_state")[0]["state"], "superseded");
    let moved = world.deliver("b1");
    assert_eq!(notices(&moved, "thread_ready")[0]["suite"], "mls-pq-1");
    assert_eq!(notices(&moved, "thread_state")[0]["state"], "superseded");
    assert_eq!(
        texts(&moved),
        ["classical"],
        "the old-thread message is sealed again on the re-keyed thread"
    );

    let reply = world.send("b1", "alice", "post-quantum");
    assert!(notices(&reply, "thread_ready").is_empty());
    assert_eq!(texts(&world.deliver("a1")), ["post-quantum"]);
    world.finish();
}

#[test]
fn concurrent_commits_resolve_to_the_smallest_hash() {
    let mut world = World::new(
        "tie-break",
        &[
            ("a1", "alice", rotating()),
            ("b1", "bob", rotating()),
            ("b2", "bob", small_options()),
        ],
    );
    world.introduce();
    world.send("a1", "bob", "hi");
    world.deliver("b1");
    world.deliver("b2");

    world.wait(11 * MINUTE);
    let from_a1 = world.tick("a1");
    let from_b1 = world.tick("b1");
    assert_eq!(list(&from_a1, "put").len(), 2);
    assert_eq!(list(&from_b1, "put").len(), 2);
    world.ack_all("a1", &from_a1);
    world.ack_all("b1", &from_b1);
    for device in ["a1", "b1", "b2"] {
        world.deliver(device);
    }
    assert_eq!(world.snapshot("b2")["held_commits"], 0);
    let at = epoch(&mut world, "b2");
    for device in ["a1", "b1"] {
        assert_eq!(
            epoch(&mut world, device),
            at,
            "{device} merged the same commit"
        );
    }
    assert_eq!(world.snapshot("a1")["intents"], 0);
    assert_eq!(world.snapshot("b1")["intents"], 0);
    world.send("b2", "alice", "settled");
    assert_eq!(texts(&world.deliver("a1")), ["settled"]);
    assert_eq!(texts(&world.deliver("b1")), ["settled"]);
    world.finish();
}

#[test]
fn a_device_behind_too_long_is_added_again() {
    let opts = options(json!({
        "rotation": { "update_every_ms": 10 * MINUTE },
        "behind_timeout_ms": 30 * MINUTE,
    }));
    let mut world = World::new(
        "resync",
        &[("a1", "alice", opts.clone()), ("b1", "bob", opts)],
    );
    world.introduce();
    let started = world.send("a1", "bob", "m1");
    let stale_welcome = world.held(
        list(&started, "put")
            .iter()
            .find(|put| envelope_kind(&put["payload"]) == "welcome")
            .unwrap(),
    );
    world.deliver("b1");

    // b1 never gets a1's self-update
    world.wait(11 * MINUTE);
    let update = world.tick("a1");
    world.ack_all("a1", &update);
    world.inbox.remove("b1");
    world.wait(3000);
    world.tick("a1");
    world.send("a1", "bob", "m2");
    let behind = world.deliver("b1");
    assert!(texts(&behind).is_empty());
    assert_eq!(notices(&behind, "thread_state")[0]["state"], "catching_up");

    world.wait(31 * MINUTE);
    let lost = world.tick("b1");
    assert!(
        list(&lost, "put").is_empty(),
        "a thread behind commits nothing"
    );
    assert_eq!(notices(&lost, "thread_state")[0]["state"], "resync");
    let publish = list(&lost, "ask")
        .iter()
        .find(|ask| ask["type"] == "publish")
        .unwrap()
        .clone();
    assert_eq!(publish["bundle"]["resync"].as_array().unwrap().len(), 1);
    let lost_thread = world.snapshot("b1")["threads"][0]["thread"].clone();
    assert_eq!(list(&lost, "taken").len(), 1, "m2 is unreadable for good");

    let old_epoch = epoch(&mut world, "b1");
    let readded = world.on_tickets("a1", "b1");
    assert_eq!(
        puts(&world, &readded),
        pairs(&[
            ("welcome", "b1"),
            ("application", "b1"),
            ("application", "b1")
        ]),
        "the retained messages are sealed again for the device added again (R8)"
    );
    let joined = world.deliver("b1");
    assert_eq!(notices(&joined, "thread_ready").len(), 1);
    let mut again = texts(&joined);
    again.sort();
    assert_eq!(
        again,
        ["m1", "m2"],
        "m2 comes back; m1 again is a duplicate for the chat layer"
    );
    assert_ne!(
        epoch(&mut world, "b1"),
        old_epoch,
        "the newer welcome replaces the held group"
    );
    assert_eq!(
        world.snapshot("b1")["threads"][0]["thread"],
        lost_thread,
        "resync recreates the same group id",
    );
    assert_eq!(world.snapshot("b1")["threads"][0]["archived"], false);
    let mut stale = stale_welcome;
    stale["id"] = json!("stale-resync-welcome");
    let before_stale = epoch(&mut world, "b1");
    let dropped = world.items("b1", vec![stale.clone()]);
    assert_eq!(list(&dropped, "taken"), &vec![stale["id"].clone()]);
    assert!(notices(&dropped, "thread_ready").is_empty());
    assert_eq!(epoch(&mut world, "b1"), before_stale);
    world.send("a1", "bob", "m3");
    assert_eq!(texts(&world.deliver("b1")), ["m3"]);
    world.send("b1", "alice", "m4");
    assert_eq!(texts(&world.deliver("a1")), ["m4"]);
    world.finish();
}

#[test]
fn a_silent_committer_is_taken_over_by_rank() {
    let mut world = World::new(
        "takeover",
        &[
            ("a1", "alice", small_options()),
            ("a2", "alice", small_options()),
            ("a3", "alice", small_options()),
            ("b1", "bob", small_options()),
        ],
    );
    let a3 = world.keys["a3"].1.clone();
    world.allowed.get_mut("alice").unwrap().remove(&a3);
    for device in ["a1", "a2", "a3", "b1"] {
        world.tick(device);
    }
    for device in ["a1", "a2", "b1"] {
        world.on_devices(device, "alice");
        world.on_devices(device, "bob");
    }
    for (device, from) in [
        ("a1", "a2"),
        ("a1", "b1"),
        ("a2", "a1"),
        ("a2", "b1"),
        ("b1", "a1"),
        ("b1", "a2"),
    ] {
        world.on_tickets(device, from);
    }
    world.send("a1", "bob", "hello");
    world.deliver("a2");
    world.deliver("b1");

    // a3 joins the device log; a1, the committer, is offline from here on
    world.allowed.get_mut("alice").unwrap().insert(a3.clone());
    for device in ["a2", "b1", "a3"] {
        world.on_devices(device, "alice");
    }
    world.on_devices("a3", "bob");
    let early = world.on_tickets("a2", "a3");
    assert!(list(&early, "put").is_empty(), "rank 1 waits for a1");
    assert_eq!(notices(&early, "device_pending")[0]["device"], json!(a3));

    world.wait(10 * MINUTE);
    let taken = world.tick("a2");
    assert_eq!(
        puts(&world, &taken),
        pairs(&[("commit", "a1"), ("commit", "b1"), ("welcome", "a3")])
    );
    world.ack("a2", &list(&taken, "put")[1]["out"].clone());
    assert_eq!(notices(&world.deliver("a3"), "thread_ready").len(), 1);
    world.deliver("b1");
    world.wait(3000);
    world.tick("a2");
    world.send("b1", "alice", "hi a3");
    assert_eq!(texts(&world.deliver("a3")), ["hi a3"]);
    assert_eq!(texts(&world.deliver("a2")), ["hi a3"]);
    world.finish();
}

#[test]
fn the_other_identity_takes_over_a_missing_device_after_its_rank_delay() {
    let mut world = World::new(
        "peer-takeover",
        &[
            ("a1", "alice", small_options()),
            ("a2", "alice", small_options()),
            ("b1", "bob", small_options()),
        ],
    );
    world.introduce();

    let a2 = world.keys["a2"].1.clone();
    world.allowed.get_mut("alice").unwrap().remove(&a2);
    world.on_devices("a1", "alice");
    world.on_devices("b1", "alice");
    world.send("a1", "bob", "shared");
    world.deliver("b1");

    world.allowed.get_mut("alice").unwrap().insert(a2.clone());
    world.on_devices("b1", "alice");
    world.on_tickets("b1", "a2");
    assert!(
        list(&world.tick("b1"), "put").is_empty(),
        "owner ranks first"
    );

    world.wait(11 * MINUTE);
    let takeover = world.tick("b1");
    assert_eq!(
        puts(&world, &takeover),
        pairs(&[("commit", "a1"), ("welcome", "a2")])
    );
    world.finish();
}

#[test]
fn only_the_primary_thread_is_rotated() {
    let rotating = rotating();
    let mut world = World::new(
        "primary-rotation",
        &[("a1", "alice", rotating.clone()), ("b1", "bob", rotating)],
    );
    world.introduce();
    world.send("a1", "bob", "first thread");
    world.send("b1", "alice", "second thread");
    let received_a = world.deliver("a1");
    let received_b = world.deliver("b1");
    assert_eq!(
        [received_a, received_b]
            .iter()
            .flat_map(|effects| list(effects, "put"))
            .filter(|put| envelope_kind(&put["payload"]) == "application")
            .count(),
        1,
        "only the message on the losing thread is sealed again"
    );

    let snapshot = world.snapshot("a1");
    let threads = list(&snapshot, "threads");
    assert_eq!(
        threads
            .iter()
            .filter(|thread| thread["primary"] == true)
            .count(),
        1
    );
    world.wait(11 * MINUTE);
    assert_eq!(
        list(&world.tick("a1"), "put").len(),
        1,
        "the non-primary thread must not self-update"
    );
    world.finish();
}

#[test]
fn an_unjoined_thread_orphan_asks_for_resync_after_the_timeout() {
    let options = options(json!({ "behind_timeout_ms": 60_000 }));
    let mut world = World::new(
        "unjoined-resync",
        &[
            ("a1", "alice", options.clone()),
            ("b1", "bob", options.clone()),
            ("b2", "bob", options),
        ],
    );
    world.introduce();
    let b2 = world.keys["b2"].1.clone();
    world.allowed.get_mut("bob").unwrap().remove(&b2);
    world.on_devices("a1", "bob");
    let sent = world.send("a1", "bob", "unjoined");
    let application = list(&sent, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "application")
        .unwrap()
        .clone();
    let held = world.held(&application);
    let waiting = world.items("b2", vec![held]);
    assert!(list(&waiting, "taken").is_empty());
    assert_eq!(world.snapshot("b2")["orphans"], 1);

    world.wait(61_000);
    let resync = world.tick("b2");
    let bundle = list(&resync, "ask")
        .iter()
        .find(|ask| ask["type"] == "publish")
        .unwrap();
    let thread =
        Envelope::from_bytes(&base64url_decode(application["payload"].as_str().unwrap()).unwrap())
            .unwrap()
            .thread;
    assert!(bundle["bundle"]["resync"]
        .as_array()
        .unwrap()
        .contains(&json!(hex(&thread))));
    world.finish();
}

#[test]
fn an_expired_ticket_bundle_is_refused_at_receipt() {
    let short = options(json!({
        "tickets": {
            "suites": ["mls-1"], "per_suite": 2, "last_resort": 1, "refill_below": 1,
            "lifetime_ms": 10 * MINUTE, "last_resort_lifetime_ms": 20 * MINUTE,
        },
    }));
    let mut world = World::new(
        "receipt-expiry",
        &[("a1", "alice", short.clone()), ("b1", "bob", short)],
    );
    world.introduce();
    let b1 = world.keys["b1"].1.clone();

    world.wait(21 * MINUTE);
    let refused = world.take_tickets("a1", "b1");
    assert_eq!(notices(&refused, "tickets_expired")[0]["count"], 3);
    assert_eq!(world.snapshot("a1")["tickets"][&b1], 0);

    let sent = world.send("a1", "bob", "expired");
    assert_eq!(codes(&sent), ["no_ticket"]);
}

#[test]
fn expired_tickets_are_dropped_and_said_so() {
    let short = options(json!({
        "tickets": {
            "suites": ["mls-1"], "per_suite": 2, "last_resort": 1, "refill_below": 1,
            "lifetime_ms": 10 * MINUTE, "last_resort_lifetime_ms": 20 * MINUTE,
        },
    }));
    let mut world = World::new(
        "expiry",
        &[("a1", "alice", short.clone()), ("b1", "bob", short)],
    );
    world.introduce();
    let b1 = world.keys["b1"].1.clone();
    assert_eq!(world.snapshot("a1")["tickets"][&b1], 3);

    world.wait(10 * MINUTE);
    let first = world.tick("a1");
    assert_eq!(notices(&first, "tickets_expired")[0]["count"], 2);
    assert!(
        !publishes(&first),
        "a1's own normal tickets ran out too, but they were issued to b1 alone: the shared \
         bundle is the same"
    );
    assert!(list(&first, "ask")
        .iter()
        .all(|ask| ask["type"] != "tickets"));

    world.wait(10 * MINUTE);
    let last = world.tick("a1");
    assert_eq!(notices(&last, "tickets_expired")[0]["count"], 1);
    assert!(list(&last, "ask")
        .iter()
        .any(|ask| ask["type"] == "tickets" && ask["device"] == json!(b1)));
    let none = world.send("a1", "bob", "nobody");
    assert_eq!(codes(&none), ["no_ticket"]);

    // a stale bundle is said to be stale on arrival; a fresh one works
    let stale = world.take_tickets("a1", "b1");
    assert_eq!(notices(&stale, "tickets_expired")[0]["count"], 3);
    world.tick("b1");
    world.on_tickets("a1", "b1");
    world.send("a1", "bob", "fresh");
    assert_eq!(texts(&world.deliver("b1")), ["fresh"]);
    world.finish();
}

fn three(name: &'static str) -> World {
    World::new(
        name,
        &[
            ("a1", "alice", small_options()),
            ("b1", "bob", small_options()),
            ("c1", "carol", small_options()),
        ],
    )
}

/// the normal tickets in the bundle last kept for `from`.
fn held_tickets(world: &World, from: &str) -> Vec<String> {
    list(&world.bundles[from], "tickets")
        .iter()
        .filter(|ticket| ticket["kind"] == "normal")
        .map(|ticket| ticket["bytes"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn two_friends_each_start_a_thread_with_a_third() {
    let mut world = three("two-friends-one-ticket");
    world.introduce();
    world.issue("c1", "a1");
    let for_a1 = held_tickets(&world, "c1");
    world.issue("c1", "b1");
    let for_b1 = held_tickets(&world, "c1");
    assert_eq!(for_a1.len(), 2);
    assert!(
        for_a1.iter().all(|ticket| !for_b1.contains(ticket)),
        "no normal ticket goes to two devices"
    );
    world.issue("c1", "a1");
    assert_eq!(
        held_tickets(&world, "c1"),
        for_a1,
        "an unused ticket is issued again, not made again"
    );

    world.send("a1", "carol", "hi from alice");
    world.send("b1", "carol", "hi from bob");
    let got = world.deliver("c1");
    assert_eq!(codes(&got), Vec::<String>::new());
    let mut got = texts(&got);
    got.sort();
    assert_eq!(got, ["hi from alice", "hi from bob"]);
    assert_eq!(notices(&world.deliver("c1"), "thread_ready").len(), 0);
    world.finish();
}

#[test]
fn a_welcome_with_a_used_ticket_resyncs_at_once() {
    let mut world = three("used-ticket-resync");
    world.introduce();
    // a misbehaving or restored device hands c1's tickets for a1 to b1 as well
    world.issue("c1", "a1");
    world.take_tickets("b1", "c1");
    world.send("a1", "carol", "first");
    assert_eq!(texts(&world.deliver_from("c1", Some("a1"))), ["first"]);
    world.send("b1", "carol", "second");
    let refused = world.deliver_from("c1", Some("b1"));
    assert_eq!(codes(&refused), ["no_ticket"]);
    assert!(texts(&refused).is_empty());
    assert_eq!(
        notices(&refused, "thread_state")[0]["state"],
        "resync",
        "no wait for the behind timeout"
    );
    assert_eq!(
        list(&refused, "taken").len(),
        1,
        "the welcome; the message after it waits"
    );
    let publish = list(&refused, "ask")
        .iter()
        .find(|ask| ask["type"] == "publish")
        .unwrap()
        .clone();
    assert_eq!(publish["bundle"]["resync"].as_array().unwrap().len(), 1);

    // the next exchange carries the ask; b1 adds c1 again from a fresh ticket and seals the
    // message again (R8)
    let readded = world.on_tickets("b1", "c1");
    assert_eq!(
        puts(&world, &readded)
            .iter()
            .filter(|(kind, _)| *kind == "welcome")
            .count(),
        1
    );
    let joined = world.deliver("c1");
    assert!(
        codes(&joined).iter().all(|code| code == "past_epoch"),
        "only the message's first sealing is unreadable: {:?}",
        codes(&joined)
    );
    assert_eq!(notices(&joined, "thread_ready").len(), 1);
    assert_eq!(texts(&joined), ["second"]);
    world.send("c1", "bob", "back");
    assert_eq!(texts(&world.deliver("b1")), ["back"]);
    world.finish();
}

/// `device` asks `from` to be added again to `thread` (R5) with its next bundle for `from`.
fn ask_readd(world: &mut World, device: &str, from: &str, thread: &Value) -> Value {
    world.issue(device, from);
    world.bundles.get_mut(device).unwrap()["resync"] = json!([thread]);
    world.take_tickets(from, device)
}

#[test]
fn a_device_added_again_gets_no_earlier_messages() {
    let mut world = World::new(
        "late-history",
        &[
            ("a1", "alice", small_options()),
            ("b1", "bob", small_options()),
            ("b2", "bob", small_options()),
        ],
    );
    world.introduce();
    world.send("b1", "alice", "m1");
    assert_eq!(texts(&world.deliver("a1")), ["m1"]);
    assert_eq!(texts(&world.deliver("b2")), ["m1"]);
    let thread = world.snapshot("b1")["threads"][0]["thread"].clone();

    // b2's key is removed, then restored: added fresh, it gets nothing sealed before
    let b2 = world.keys["b2"].1.clone();
    world.allowed.get_mut("bob").unwrap().remove(&b2);
    let removed = world.on_devices("b1", "bob");
    world.ack_all("b1", &removed);
    world.on_devices("a1", "bob");
    world.deliver("a1");
    world.deliver("b2");
    world.send("b1", "alice", "m2");
    assert_eq!(texts(&world.deliver("a1")), ["m2"]);
    assert!(!world.inbox.contains_key("b2"));
    world.allowed.get_mut("bob").unwrap().insert(b2);
    world.restore("b2");
    world.tick("b2");
    world.on_devices("b2", "bob");
    world.on_devices("b2", "alice");
    world.on_devices("a1", "bob");
    let added = world.on_devices("b1", "bob");
    assert_eq!(
        puts(&world, &added),
        pairs(&[("commit", "a1"), ("welcome", "b2")]),
        "the restored key is added fresh, with nothing sealed again"
    );
    world.ack_all("b1", &added);
    // b1 still held the tickets b2 had before it was reset: the welcome cannot be opened, and
    // b2 (with no record of that ticket) does not ask for anything
    let stale = world.deliver("b2");
    assert_eq!(codes(&stale), ["no_ticket"]);
    assert!(texts(&stale).is_empty());
    let bundle = world.issue("b2", "b1");
    assert!(bundle["ask"][0]["bundle"]["resync"]
        .as_array()
        .is_none_or(Vec::is_empty));
    world.deliver("a1");
    world.send("b1", "alice", "m3");
    assert_eq!(texts(&world.deliver("a1")), ["m3"]);
    assert!(texts(&world.deliver("b2")).is_empty());

    // once b2 asks, b1 adds it again from its fresh tickets and seals again only what came
    // after b2 was added
    let readded = ask_readd(&mut world, "b2", "b1", &thread);
    world.ack_all("b1", &readded);
    let queued: Vec<&str> = world.inbox["b2"]
        .iter()
        .map(|(_, item)| envelope_kind(&item["payload"]))
        .collect();
    assert_eq!(
        queued,
        ["welcome", "application"],
        "the welcome and m3 again: m1 and m2 came before b2 was added"
    );
    let again = world.deliver("b2");
    assert_eq!(notices(&again, "thread_ready").len(), 1);
    assert_eq!(texts(&again), ["m3"]);
    world.send("b1", "alice", "m4");
    assert_eq!(texts(&world.deliver("b2")), ["m4"]);

    // the re-add moved the lineage past m1, so b1 seals m1 again (R8) for a1 alone; a later
    // re-add still sends b2 only m3 and m4: the re-seal does not move m1 past b2's join
    world.tick("b1");
    world.deliver("a1");
    let readded = ask_readd(&mut world, "b2", "b1", &thread);
    world.ack_all("b1", &readded);
    let queued = world.inbox["b2"]
        .iter()
        .filter(|(_, item)| envelope_kind(&item["payload"]) == "application")
        .count();
    assert_eq!(queued, 2, "only m3 and m4 again");
    world.finish();
}

#[test]
fn a_device_is_added_again_a_few_times_a_day() {
    let mut world = World::new(
        "readd-limit",
        &[
            ("a1", "alice", small_options()),
            ("b1", "bob", small_options()),
        ],
    );
    world.introduce();
    world.send("a1", "bob", "m1");
    assert_eq!(texts(&world.deliver("b1")), ["m1"]);
    let thread = world.snapshot("a1")["threads"][0]["thread"].clone();
    let welcomes = |world: &World, effects: &Value| {
        puts(world, effects)
            .iter()
            .filter(|(kind, to)| *kind == "welcome" && to == "b1")
            .count()
    };
    // b1 (here a device that keeps asking) is added again at most three times a day
    for round in 0..4 {
        let readded = ask_readd(&mut world, "b1", "a1", &thread);
        assert_eq!(
            welcomes(&world, &readded),
            usize::from(round < 3),
            "round {round}"
        );
        world.deliver("b1");
    }
    world.wait(24 * 60 * MINUTE);
    let readded = ask_readd(&mut world, "b1", "a1", &thread);
    assert_eq!(
        welcomes(&world, &readded),
        1,
        "a day later it may ask again"
    );
    world.finish();
}

#[test]
fn forged_welcomes_cannot_grow_the_resync_list() {
    let mut world = three("resync-flood");
    world.introduce();
    let to_bob = world.send("a1", "bob", "first");
    let welcome = list(&to_bob, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "welcome")
        .unwrap()
        .clone();
    assert_eq!(texts(&world.deliver("b1")), ["first"]);
    let to_carol = world.send("a1", "carol", "other");
    let foreign = list(&to_carol, "put")
        .iter()
        .find(|put| envelope_kind(&put["payload"]) == "welcome")
        .unwrap()
        .clone();
    // the used welcome replayed under new thread ids: each looks like a welcome for an unknown thread
    let forge = |world: &World, put: &Value, n: u8| {
        let mut envelope =
            Envelope::from_bytes(&base64url_decode(put["payload"].as_str().unwrap()).unwrap())
                .unwrap();
        envelope.thread = vec![n; 16];
        let mut put = put.clone();
        put["payload"] = json!(base64url_encode(&envelope.to_bytes()));
        world.held(&put)
    };
    let resync = |world: &mut World| {
        let bundle = world.issue("b1", "a1");
        list(&bundle, "ask")[0]["bundle"]["resync"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    };
    let flood: Vec<Value> = (0..24).map(|n| forge(&world, &welcome, n)).collect();
    let flooded = world.items("b1", flood);
    assert_eq!(codes(&flooded), vec!["no_ticket"; 24]);
    assert_eq!(list(&flooded, "taken").len(), 24);
    let asked = resync(&mut world);
    assert_eq!(
        asked,
        (16..24u8).map(|n| json!(hex(&[n; 16]))).collect::<Vec<_>>(),
        "eight per friend, the newest kept"
    );
    // a welcome naming a ticket b1 never issued is traced to no one and asks nothing
    let unknown: Vec<Value> = (100..104).map(|n| forge(&world, &foreign, n)).collect();
    let refused = world.items("b1", unknown);
    assert_eq!(codes(&refused), vec!["no_ticket"; 4]);
    assert_eq!(resync(&mut world), asked);
    world.wait(7 * 24 * 60 * MINUTE);
    world.tick("b1");
    assert!(resync(&mut world).is_empty(), "an ask lasts a week");
    world.finish();
}
