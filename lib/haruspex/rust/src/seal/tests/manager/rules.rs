//! the committer rules of contracts 6.6 as shared scenarios: lazy rotation (R2) and the re-key
//! to the current suite, the tie-break of concurrent commits (R3), resync (R5), takeover of a
//! silent committer (R1), and ticket expiry. every lifetime and wait is the scenario's `now`.
//!
//! assumption (CHAT): pending CHAT-ORDER (HP-1): these pin the rules as written, not as checked.

use super::*;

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
    world.ack_all("a1", &update);
    let held = world.deliver("b1");
    assert_eq!(
        list(&held, "taken").len(),
        1,
        "a lone direct commit merges at once"
    );
    world.wait(3000);
    let merged = world.tick("a1");
    assert_eq!(notices(&merged, "rotated").len(), 1);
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
    world.on_tickets("a1", "b1");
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
    world.on_tickets("a1", "b1");
    let rekeyed = world.tick("a1");
    assert_eq!(
        puts(&world, &rekeyed),
        pairs(&[("application", "b1"), ("welcome", "b1")])
    );
    assert_eq!(notices(&rekeyed, "thread_ready")[0]["suite"], "mls-pq-1");
    assert_eq!(notices(&rekeyed, "thread_state")[0]["state"], "superseded");
    let moved = world.deliver("b1");
    assert_eq!(notices(&moved, "thread_ready")[0]["suite"], "mls-pq-1");
    assert_eq!(notices(&moved, "thread_state")[0]["state"], "superseded");
    assert!(texts(&moved).is_empty(), "the notice is not a message");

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
    assert_eq!(
        world.snapshot("b2")["held_commits"],
        2,
        "b2 holds both for the window"
    );
    // a1 and b1 decided on delivery (their own windows had passed); b2 decides at its window
    world.wait(3000);
    world.tick("b2");
    let at = epoch(&mut world, "b2");
    for device in ["a1", "b1"] {
        assert_eq!(
            epoch(&mut world, device),
            at,
            "{device} merged the same commit"
        );
    }
    let losers: Vec<&str> = ["a1", "b1"]
        .into_iter()
        .filter(|device| world.snapshot(device)["intents"] == 1)
        .collect();
    assert_eq!(losers.len(), 1, "exactly one commit wins");
    let loser = losers[0];

    // the loser rebuilds its self-update on the winning epoch after the backoff
    world.wait(5000);
    let again = world.tick(loser);
    assert_eq!(list(&again, "put").len(), 2);
    world.ack_all(loser, &again);
    for device in ["a1", "b1", "b2"] {
        if device != loser {
            world.deliver(device);
        }
    }
    world.wait(3000);
    assert_eq!(notices(&world.tick(loser), "rotated").len(), 1);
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
    world.send("a1", "bob", "m1");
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

    let readded = world.on_tickets("a1", "b1");
    assert_eq!(puts(&world, &readded), pairs(&[("welcome", "b1")]));
    let joined = world.deliver("b1");
    assert_eq!(notices(&joined, "thread_ready").len(), 1);
    assert_eq!(
        world.snapshot("b1")["threads"][0]["thread"],
        lost_thread,
        "resync recreates the same group id",
    );
    assert_eq!(world.snapshot("b1")["threads"][0]["archived"], false);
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
    let refused = world.on_tickets("a1", "b1");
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
    assert!(publishes(&first), "a1's own tickets ran out too");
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
    let stale = world.on_tickets("a1", "b1");
    assert_eq!(notices(&stale, "tickets_expired")[0]["count"], 3);
    world.tick("b1");
    world.on_tickets("a1", "b1");
    world.send("a1", "bob", "fresh");
    assert_eq!(texts(&world.deliver("b1")), ["fresh"]);
    world.finish();
}
