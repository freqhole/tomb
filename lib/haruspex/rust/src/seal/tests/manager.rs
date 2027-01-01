//! the manager's shared scenarios: each one is played live through the json `call` boundary (with
//! asserts on what it means), recorded as a transcript in `rust/fixtures/seal/scenario-*.json`,
//! and replayed. mls is not deterministic from a seed, so a transcript carries every input and,
//! after each step that made new key material (a commit, a welcome or new tickets), the device's
//! state; replay restores it there. `expect` is the step's effects normalized the same way here
//! and in `seal-wasm/tests/shared/checks.mjs`: `state` as a flag, each put's payload as its
//! envelope kind, a published bundle's tickets as `{suite, kind}`, errors as codes.
//!
//! `SEAL_WRITE_FIXTURES=1 cargo test -p haruspex --features test-utils,seal seal::tests::manager`
//! rewrites them (or the same filter in `seal-wasm`, where the module also runs).

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use serde_json::{json, Value};

use crate::seal::manager::types::{base64url_decode, base64url_encode};
use crate::seal::suite::LIBRARY;
use crate::seal::{Envelope, EnvelopeKind, Seal, MLS_KIND};

const FORMAT: &str = "haruspex-seal-scenario-1";
const START: u64 = 1_700_000_000_000;

mod rules;

#[test]
fn v1_book_starts_fresh_and_v2_book_resumes() {
    use crate::seal::{AllowedDevices, DeviceSeed, SealError, SealOptions, SealRng};

    let me = DeviceSeed {
        seed: [7; 32],
        identity: "alice".into(),
    };
    let options = SealOptions::default();
    let rng = SealRng::Seeded([9; 32]);
    let peer = "bob".to_string();
    let active = BTreeSet::from(["bob-device".to_string()]);
    let mut original = Seal::new(None, me.clone(), options.clone(), rng).unwrap();
    let state = original.on_devices(&peer, &active, START).state.unwrap();
    assert_eq!(state[0], 2);

    let mut resumed = Seal::new(Some(state.clone()), me.clone(), options.clone(), rng).unwrap();
    assert!(resumed.on_devices(&peer, &active, START).state.is_none());

    let mut old = state.clone();
    old[0] = 1;
    let version = old.windows(5).position(|part| part == b"\"v\":2").unwrap();
    old[version + 4] = b'1';
    let mut fresh = Seal::new(Some(old.clone()), me.clone(), options.clone(), rng).unwrap();
    let baseline = fresh
        .on_items(Vec::new(), &AllowedDevices::default(), START)
        .state
        .unwrap();
    assert_eq!(baseline[0], 2);
    assert!(fresh.on_devices(&peer, &active, START).state.is_some());

    let capped = SealOptions {
        max_state_bytes: baseline.len(),
        ..options.clone()
    };
    let mut limited = Seal::new(Some(old), me.clone(), capped, rng).unwrap();
    assert_eq!(
        limited.on_devices(&peer, &active, START).errors,
        [SealError::StateTooLarge]
    );
    let restored = limited.on_items(Vec::new(), &AllowedDevices::default(), START);
    assert!(restored.errors.is_empty());
    assert_eq!(restored.state.unwrap(), baseline);

    let mut unknown = state;
    unknown[0] = 3;
    assert!(matches!(
        Seal::new(Some(unknown), me, options, rng),
        Err(SealError::MalformedEnvelope)
    ));
}

fn fixture_path(name: &str) -> PathBuf {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let dir = manifest.join("fixtures/seal");
    let dir = if dir.is_dir() {
        dir
    } else {
        manifest.join("../rust/fixtures/seal")
    };
    dir.join(format!("scenario-{name}.json"))
}

fn small_options() -> Value {
    json!({
        "current_suite": "mls-1",
        "tickets": { "suites": ["mls-1"], "per_suite": 2, "last_resort": 1, "refill_below": 1 },
    })
}

fn envelope_kind(payload: &Value) -> &'static str {
    let bytes = base64url_decode(payload.as_str().unwrap_or_default()).unwrap_or_default();
    match Envelope::from_bytes(&bytes).map(|envelope| envelope.kind) {
        Ok(EnvelopeKind::Welcome) => "welcome",
        Ok(EnvelopeKind::Commit) => "commit",
        Ok(_) => "application",
        Err(_) => "malformed",
    }
}

/// the comparable part of a `call` output (see the module doc).
fn normal(output: &Value) -> Value {
    if output.get("put").is_none() {
        return output.clone();
    }
    let puts: Vec<Value> = output["put"]
        .as_array()
        .unwrap()
        .iter()
        .map(|put| {
            let mut put = put.clone();
            let kind = envelope_kind(&put["payload"]);
            put.as_object_mut().unwrap().remove("payload");
            put["envelope"] = json!(kind);
            put
        })
        .collect();
    let asks: Vec<Value> = output["ask"]
        .as_array()
        .unwrap()
        .iter()
        .map(|ask| {
            let mut ask = ask.clone();
            if ask["type"] == "publish" {
                let tickets: Vec<Value> = ask["bundle"]["tickets"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|ticket| json!({ "suite": ticket["suite"], "kind": ticket["kind"] }))
                    .collect();
                ask["bundle"]["tickets"] = json!(tickets);
            }
            ask
        })
        .collect();
    let errors: Vec<Value> = output["errors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|error| error["code"].clone())
        .collect();
    json!({
        "state": !output["state"].is_null(),
        "put": puts,
        "deliver": output["deliver"],
        "taken": output["taken"],
        "ask": asks,
        "emit": output["emit"],
        "errors": errors,
    })
}

/// whether a step made key material the replay cannot remake, so its state is recorded.
fn keeps_state(output: &Value) -> bool {
    let made = |list: &str, test: &dyn Fn(&Value) -> bool| {
        output
            .get(list)
            .and_then(Value::as_array)
            .is_some_and(|items| items.iter().any(test))
    };
    !output["state"].is_null()
        && (made("put", &|put| {
            envelope_kind(&put["payload"]) != "application"
        }) || made("ask", &|ask| ask["type"] == "publish"))
}

fn build(config: &Value, state: Option<&Value>) -> Seal {
    let mut config = config.clone();
    if let Some(state) = state {
        config["state"] = state.clone();
    }
    Seal::from_json(&config.to_string()).expect("a scenario device builds")
}

/// replays a transcript through `call`; returns the number of steps checked.
fn replay(fixture: &Value) -> usize {
    assert_eq!(fixture["format"], FORMAT);
    let configs = fixture["devices"].as_object().unwrap();
    let mut seals: BTreeMap<&str, Seal> = configs
        .iter()
        .map(|(name, config)| (name.as_str(), build(config, None)))
        .collect();
    let steps = fixture["steps"].as_array().unwrap();
    for (at, step) in steps.iter().enumerate() {
        let name = step["device"].as_str().unwrap();
        let seal = seals.get_mut(name).unwrap();
        let output: Value = serde_json::from_str(
            &seal.call(step["method"].as_str().unwrap(), &step["input"].to_string()),
        )
        .unwrap();
        assert_eq!(
            normal(&output),
            step["expect"],
            "{} step {at} ({name} {})",
            fixture["name"],
            step["method"]
        );
        if let Some(state) = step.get("state") {
            seals.insert(name, build(&configs[name], Some(state)));
        }
    }
    steps.len()
}

struct World {
    name: &'static str,
    configs: BTreeMap<String, Value>,
    seals: BTreeMap<String, Seal>,
    /// device name to (identity, device key).
    keys: BTreeMap<String, (String, String)>,
    allowed: BTreeMap<String, BTreeSet<String>>,
    bundles: BTreeMap<String, Value>,
    /// held items per receiving device, with the sending device's name.
    inbox: BTreeMap<String, Vec<(String, Value)>>,
    steps: Vec<Value>,
    now: u64,
}

impl World {
    /// `devices` are `(name, identity, options)`; seeds are fixed per position, and within an
    /// identity the names sort the same way as the device keys (so `x1` is the committer).
    fn new(name: &'static str, devices: &[(&str, &str, Value)]) -> World {
        let mut world = World {
            name,
            configs: BTreeMap::new(),
            seals: BTreeMap::new(),
            keys: BTreeMap::new(),
            allowed: BTreeMap::new(),
            bundles: BTreeMap::new(),
            inbox: BTreeMap::new(),
            steps: Vec::new(),
            now: START,
        };
        let mut by_identity: BTreeMap<&str, Vec<(&str, &Value)>> = BTreeMap::new();
        for (device, identity, options) in devices {
            by_identity
                .entry(identity)
                .or_default()
                .push((device, options));
        }
        let mut seed_byte = 0u8;
        for (identity, mut names) in by_identity {
            names.sort_by_key(|(name, _)| *name);
            let mut made: Vec<(String, Value)> = names
                .iter()
                .map(|_| {
                    seed_byte += 1;
                    let me =
                        json!({ "seed": base64url_encode(&[seed_byte; 32]), "identity": identity });
                    let key = build(&json!({ "me": me }), None)
                        .device_ref()
                        .device
                        .clone();
                    (key, me)
                })
                .collect();
            made.sort_by(|a, b| a.0.cmp(&b.0));
            for ((device, options), (key, me)) in names.into_iter().zip(made) {
                seed_byte += 1;
                let config = json!({
                    "me": me,
                    "options": options,
                    "rng_seed": base64url_encode(&[0x80 | seed_byte; 32]),
                });
                world.seals.insert(device.to_string(), build(&config, None));
                world.configs.insert(device.to_string(), config);
                world
                    .allowed
                    .entry(identity.to_string())
                    .or_default()
                    .insert(key.clone());
                world
                    .keys
                    .insert(device.to_string(), (identity.to_string(), key));
            }
        }
        world
    }

    fn name_of(&self, key: &str) -> String {
        self.keys
            .iter()
            .find(|(_, (_, device))| device == key)
            .map(|(name, _)| name.clone())
            .expect("a known device key")
    }

    fn held(&self, put: &Value) -> Value {
        let payload = base64url_decode(put["payload"].as_str().unwrap()).unwrap();
        let mut hasher = blake3::Hasher::new();
        hasher.update(MLS_KIND.as_bytes());
        hasher.update(&[0]);
        hasher.update(&payload);
        json!({
            "id": hasher.finalize().to_hex().to_string(),
            "kind": put["kind"],
            "suite": put["suite"],
            "target": put["target"],
            "slot": put["slot"],
            "payload": put["payload"],
            "received_at": self.now,
            "via": { "type": "direct" },
        })
    }

    fn allowed_json(&self) -> Value {
        json!(self.allowed)
    }

    /// one recorded step: ungated puts land in the targets' inboxes, a published bundle is kept.
    fn call(&mut self, device: &str, method: &str, mut input: Value) -> Value {
        if !matches!(method, "snapshot" | "pending_devices") {
            self.now += 1000;
            input["now"] = json!(self.now);
        }
        let output: Value = serde_json::from_str(
            &self
                .seals
                .get_mut(device)
                .unwrap()
                .call(method, &input.to_string()),
        )
        .unwrap();
        let mut step = json!({
            "device": device,
            "method": method,
            "input": input,
            "expect": normal(&output),
        });
        if keeps_state(&output) {
            step["state"] = output["state"].clone();
        }
        self.steps.push(step);
        for put in output
            .get("put")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if put["gate"]["type"] == "none" {
                let to = self.name_of(put["target"].as_str().unwrap());
                let held = self.held(put);
                self.inbox
                    .entry(to)
                    .or_default()
                    .push((device.to_string(), held));
            }
        }
        for ask in output
            .get("ask")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if ask["type"] == "publish" {
                self.bundles
                    .insert(device.to_string(), ask["bundle"].clone());
            }
        }
        output
    }

    fn tick(&mut self, device: &str) -> Value {
        self.call(device, "tick", json!({}))
    }

    /// lets time pass between steps (the manager only sees it in the next `now`).
    fn wait(&mut self, ms: u64) {
        self.now += ms;
    }

    /// acks every put of `effects` as stored, one step each.
    fn ack_all(&mut self, device: &str, effects: &Value) {
        for put in list(effects, "put").clone() {
            self.ack(device, &put["out"]);
        }
    }

    fn on_devices(&mut self, device: &str, identity: &str) -> Value {
        let active = self.allowed.get(identity).cloned().unwrap_or_default();
        self.call(
            device,
            "on_devices",
            json!({ "identity": identity, "active": active }),
        )
    }

    /// `from` issues its tickets for `device` (one recorded step) and `device` takes them.
    fn on_tickets(&mut self, device: &str, from: &str) -> Value {
        self.issue(from, device);
        self.take_tickets(device, from)
    }

    /// `from` issues its tickets for `device`; the bundle is kept as `from`'s.
    fn issue(&mut self, from: &str, device: &str) -> Value {
        let key = self.keys[device].1.clone();
        self.call(from, "issue", json!({ "device": key }))
    }

    /// `device` takes the bundle last kept for `from`, as it stands.
    fn take_tickets(&mut self, device: &str, from: &str) -> Value {
        let input = json!({ "bundle": self.bundles[from], "allowed": self.allowed_json() });
        self.call(device, "on_tickets", input)
    }

    fn send(&mut self, device: &str, to: &str, text: &str) -> Value {
        let input = json!({
            "to": { "type": "person", "id": to },
            "content_type": "text/plain",
            "body": base64url_encode(text.as_bytes()),
        });
        self.call(device, "send", input)
    }

    fn items(&mut self, device: &str, items: Vec<Value>) -> Value {
        let input = json!({ "items": items, "allowed": self.allowed_json() });
        self.call(device, "on_items", input)
    }

    /// hands over the device's inbox (only what `from` sent, when given), oldest first.
    fn deliver_from(&mut self, device: &str, from: Option<&str>) -> Value {
        let inbox = self.inbox.remove(device).unwrap_or_default();
        let (now, later): (Vec<_>, Vec<_>) = inbox
            .into_iter()
            .partition(|(sender, _)| from.is_none_or(|from| from == sender));
        if !later.is_empty() {
            self.inbox.insert(device.to_string(), later);
        }
        self.items(device, now.into_iter().map(|(_, item)| item).collect())
    }

    fn deliver(&mut self, device: &str) -> Value {
        self.deliver_from(device, None)
    }

    fn ack(&mut self, device: &str, out: &Value) -> Value {
        self.call(
            device,
            "on_ack",
            json!({ "out": out, "result": { "type": "stored" } }),
        )
    }

    fn refuse_not_allowed(&mut self, device: &str, put: &Value) -> Value {
        let recipient = self.name_of(put["target"].as_str().unwrap());
        let item_id = self.held(put)["id"].as_str().unwrap().to_string();
        let effects = self.call(
            device,
            "on_ack",
            json!({
                "out": put["out"],
                "result": { "type": "refused", "reason": "not_allowed" },
            }),
        );
        if let Some(inbox) = self.inbox.get_mut(&recipient) {
            inbox.retain(|(_, item)| item["id"] != item_id);
        }
        effects
    }

    fn snapshot(&mut self, device: &str) -> Value {
        self.call(device, "snapshot", json!({}))
    }

    /// `device` is restored from its key alone (a lost or reset device): its state starts over.
    /// recorded as a no-op step carrying a v1 state, which every replay loads as a fresh book.
    fn restore(&mut self, device: &str) {
        let fresh = base64url_encode(&[1]);
        let seal = build(&self.configs[device], Some(&json!(fresh)));
        self.seals.insert(device.to_string(), seal);
        self.inbox.remove(device);
        let input = json!({ "thread": "00" });
        self.call(device, "pending_devices", input);
        self.steps.last_mut().unwrap()["state"] = json!(fresh);
    }

    /// every device publishes, learns both identities' device sets and every other bundle.
    fn introduce(&mut self) {
        let names: Vec<String> = self.seals.keys().cloned().collect();
        let identities: Vec<String> = self.allowed.keys().cloned().collect();
        for name in &names {
            let effects = self.tick(name);
            assert!(publishes(&effects), "{name} publishes its tickets");
        }
        for name in &names {
            for identity in &identities {
                self.on_devices(name, identity);
            }
        }
        for name in &names {
            for from in &names {
                if from != name {
                    let effects = self.on_tickets(name, from);
                    assert_eq!(codes(&effects), Vec::<String>::new());
                }
            }
        }
    }

    /// replays what was just recorded, then writes it (`SEAL_WRITE_FIXTURES=1`) or replays the
    /// committed transcript.
    fn finish(self) {
        let fixture = json!({
            "format": FORMAT,
            "library": LIBRARY,
            "name": self.name,
            "devices": self.configs,
            "steps": self.steps,
        });
        assert_eq!(replay(&fixture), self.steps.len());
        let path = fixture_path(self.name);
        if std::env::var_os("SEAL_WRITE_FIXTURES").is_some() {
            std::fs::write(
                &path,
                serde_json::to_string_pretty(&fixture).unwrap() + "\n",
            )
            .unwrap();
            return;
        }
        let text = std::fs::read_to_string(&path).unwrap_or_else(|_| {
            panic!(
                "{} is missing: run with SEAL_WRITE_FIXTURES=1",
                path.display()
            )
        });
        assert!(replay(&serde_json::from_str(&text).unwrap()) > 0);
    }
}

fn list<'a>(effects: &'a Value, field: &str) -> &'a Vec<Value> {
    effects[field].as_array().unwrap()
}

fn publishes(effects: &Value) -> bool {
    list(effects, "ask")
        .iter()
        .any(|ask| ask["type"] == "publish")
}

fn codes(effects: &Value) -> Vec<String> {
    list(effects, "errors")
        .iter()
        .map(|error| error["code"].as_str().unwrap().to_string())
        .collect()
}

fn texts(effects: &Value) -> Vec<String> {
    list(effects, "deliver")
        .iter()
        .map(|delivery| {
            String::from_utf8(base64url_decode(delivery["body"].as_str().unwrap()).unwrap())
                .unwrap()
        })
        .collect()
}

fn notices(effects: &Value, kind: &str) -> Vec<Value> {
    list(effects, "emit")
        .iter()
        .filter(|notice| notice["type"] == kind)
        .cloned()
        .collect()
}

/// (envelope kind, target name) of each put.
fn puts(world: &World, effects: &Value) -> Vec<(&'static str, String)> {
    list(effects, "put")
        .iter()
        .map(|put| {
            (
                envelope_kind(&put["payload"]),
                world.name_of(put["target"].as_str().unwrap()),
            )
        })
        .collect()
}

fn four(name: &'static str) -> World {
    World::new(
        name,
        &[
            ("a1", "alice", small_options()),
            ("a2", "alice", small_options()),
            ("b1", "bob", small_options()),
            ("b2", "bob", small_options()),
        ],
    )
}

fn pairs(list: &[(&'static str, &str)]) -> Vec<(&'static str, String)> {
    list.iter()
        .map(|(kind, to)| (*kind, to.to_string()))
        .collect()
}

#[test]
fn two_friends_with_two_devices_each() {
    let mut world = four("two-friends");
    world.introduce();
    let sent = world.send("a1", "bob", "hi from a1");
    assert_eq!(notices(&sent, "thread_ready").len(), 1);
    assert_eq!(
        puts(&world, &sent),
        pairs(&[
            ("welcome", "a2"),
            ("welcome", "b1"),
            ("welcome", "b2"),
            ("application", "a2"),
            ("application", "b1"),
            ("application", "b2"),
        ])
    );
    for device in ["a2", "b1", "b2"] {
        let got = world.deliver(device);
        assert_eq!(texts(&got), ["hi from a1"], "{device}");
        assert_eq!(notices(&got, "thread_ready").len(), 1, "{device}");
        assert_eq!(list(&got, "taken").len(), 2, "{device}");
        assert!(list(&got, "put").is_empty(), "{device} commits nothing");
    }
    let reply = world.send("b2", "alice", "hi from b2");
    assert!(
        notices(&reply, "thread_ready").is_empty(),
        "the primary thread is reused"
    );
    for device in ["a1", "a2", "b1"] {
        assert_eq!(texts(&world.deliver(device)), ["hi from b2"], "{device}");
    }
    let view = world.snapshot("a1");
    assert_eq!(view["threads"][0]["members"].as_array().unwrap().len(), 4);
    assert_eq!(view["threads"][0]["primary"], true);
    world.finish();
}

#[test]
fn a_device_is_added_after_its_tickets_arrive() {
    let mut world = four("device-added");
    world
        .allowed
        .insert("alice".into(), BTreeSet::from([world.keys["a1"].1.clone()]));
    for device in ["a1", "a2", "b1", "b2"] {
        world.tick(device);
    }
    for device in ["a1", "b1", "b2"] {
        world.on_devices(device, "alice");
        world.on_devices(device, "bob");
    }
    for (device, from) in [
        ("a1", "b1"),
        ("a1", "b2"),
        ("b1", "a1"),
        ("b1", "b2"),
        ("b2", "a1"),
        ("b2", "b1"),
    ] {
        world.on_tickets(device, from);
    }
    world.send("a1", "bob", "hello");
    world.deliver("b1");
    world.deliver("b2");

    let a2 = world.keys["a2"].1.clone();
    world.allowed.get_mut("alice").unwrap().insert(a2.clone());
    let pending = world.on_devices("a1", "alice");
    assert_eq!(
        list(&pending, "ask"),
        &vec![json!({ "type": "tickets", "device": a2 })]
    );
    assert_eq!(notices(&pending, "device_pending").len(), 1);
    for device in ["b1", "b2"] {
        let seen = world.on_devices(device, "alice");
        assert_eq!(
            notices(&seen, "device_pending")[0]["device"],
            json!(a2),
            "{device}"
        );
    }
    let added = world.on_tickets("a1", "a2");
    assert_eq!(
        puts(&world, &added),
        pairs(&[("commit", "b1"), ("commit", "b2"), ("welcome", "a2")])
    );
    let commit = list(&added, "put")[0]["out"].clone();
    assert_eq!(
        list(&added, "put")[2]["gate"],
        json!({ "type": "after_ack", "commit": commit })
    );
    assert!(
        !world.inbox.contains_key("a2"),
        "the welcome waits for the commit's ack"
    );
    world.on_devices("a2", "alice");
    world.on_devices("a2", "bob");
    let released = world.ack("a1", &commit);
    assert_eq!(puts(&world, &released), pairs(&[("welcome", "a2")]));
    let joined = world.deliver("a2");
    assert_eq!(notices(&joined, "thread_ready").len(), 1);
    for device in ["b1", "b2"] {
        let got = world.deliver(device);
        assert_eq!(codes(&got), Vec::<String>::new(), "{device}");
        assert_eq!(list(&got, "taken").len(), 1, "{device}");
    }
    world.send("b1", "alice", "welcome a2");
    assert_eq!(texts(&world.deliver("a2")), ["welcome a2"]);
    assert_eq!(texts(&world.deliver("a1")), ["welcome a2"]);
    assert_eq!(texts(&world.deliver("b2")), ["welcome a2"]);
    world.finish();
}

#[test]
fn a_removed_device_cannot_read_later_messages() {
    let mut world = four("device-removed");
    world.introduce();
    world.send("a1", "bob", "hi");
    for device in ["a2", "b1", "b2"] {
        world.deliver(device);
    }
    world.send("a2", "bob", "before removal");

    let a1 = world.keys["a1"].1.clone();
    world.allowed.insert("alice".into(), BTreeSet::from([a1]));
    let removed = world.on_devices("a1", "alice");
    assert_eq!(
        puts(&world, &removed),
        pairs(&[("commit", "b1"), ("commit", "b2")])
    );
    // the commit settles once a relay took it (R4); a1 merges it before it reads the next epoch
    world.ack("a1", &list(&removed, "put")[0]["out"].clone());
    world.on_devices("b1", "alice");
    world.on_devices("b2", "alice");

    // a removal applies at once: what the removed device sent is refused from then on
    let refused = world.deliver_from("b1", Some("a2"));
    assert!(list(&refused, "taken").is_empty());
    assert!(texts(&refused).is_empty());
    let commit = world.deliver("b1");
    assert_eq!(codes(&commit), Vec::<String>::new());
    assert!(!world.inbox.contains_key("a2"));

    let later = world.send("b1", "alice", "after removal");
    assert_eq!(
        puts(&world, &later),
        pairs(&[("application", "a1"), ("application", "b2")])
    );
    let forwarded = world.held(&list(&later, "put")[0]);
    let unread = world.items("a2", vec![forwarded]);
    assert!(texts(&unread).is_empty());
    assert!(list(&unread, "taken").is_empty());
    assert_eq!(
        texts(&world.deliver_from("a1", Some("b1"))),
        ["after removal"]
    );
    world.finish();
}

#[test]
fn offline_delivery_sorts_and_holds_orphans() {
    let mut world = four("offline-delivery");
    for device in ["a1", "a2", "b1", "b2"] {
        world.tick(device);
    }
    for device in ["a1", "a2", "b1", "b2"] {
        world.on_devices(device, "alice");
        world.on_devices(device, "bob");
    }
    // a1 holds no ticket of b2: b2 is left out and added by its own committer, b1
    for (device, from) in [
        ("a1", "a2"),
        ("a1", "b1"),
        ("b1", "b2"),
        ("b1", "a1"),
        ("b1", "a2"),
    ] {
        world.on_tickets(device, from);
    }
    let sent = world.send("a1", "bob", "m1");
    let b2 = world.keys["b2"].1.clone();
    assert_eq!(notices(&sent, "device_pending")[0]["device"], json!(b2));
    world.deliver("a2");
    let joined = world.deliver("b1");
    assert_eq!(texts(&joined), ["m1"]);
    assert_eq!(
        puts(&world, &joined),
        pairs(&[("commit", "a1"), ("commit", "a2"), ("welcome", "b2")])
    );
    let commit = list(&joined, "put")[0]["out"].clone();
    // the commit settles (R4) before b1 writes into the epoch it makes; the welcome is held back
    // so b2 sees m3 first
    world.ack("b1", &commit);
    let welcome = world.inbox.remove("b2").unwrap();
    world.wait(3000);
    world.tick("b1");
    world.send("b1", "alice", "m3");

    let early = world.deliver("b2");
    assert!(list(&early, "taken").is_empty(), "m3 waits for the welcome");
    assert_eq!(codes(&early), Vec::<String>::new());
    assert_eq!(world.snapshot("b2")["orphans"], 1);
    world.inbox.entry("b2".into()).or_default().extend(welcome);
    let late = world.deliver("b2");
    assert_eq!(texts(&late), ["m3"]);
    assert_eq!(list(&late, "taken").len(), 2);

    // a1 was offline: m3 and the commit arrive in one batch, the newest first
    let mut batch = world.inbox.remove("a1").unwrap();
    batch.reverse();
    let got = world.items("a1", batch.into_iter().map(|(_, item)| item).collect());
    assert_eq!(texts(&got), ["m3"]);
    assert_eq!(codes(&got), Vec::<String>::new());
    assert_eq!(texts(&world.deliver("a2")), ["m3"]);
    world.finish();
}

#[test]
fn duplicates_are_dropped_before_any_crypto() {
    let mut world = four("duplicate");
    world.introduce();
    world.send("a1", "bob", "once");
    world.deliver("b1");
    let sent = world.send("a1", "bob", "only once");
    let b1 = world.keys["b1"].1.clone();
    let put = list(&sent, "put")
        .iter()
        .find(|put| put["target"] == json!(b1))
        .unwrap()
        .clone();
    let item = world.held(&put);
    let both = world.items("b1", vec![item.clone(), item.clone()]);
    assert_eq!(texts(&both), ["only once"]);
    assert_eq!(list(&both, "taken"), &vec![item["id"].clone()]);

    let again = world.items("b1", vec![item.clone()]);
    assert!(texts(&again).is_empty());
    assert_eq!(list(&again, "taken"), &vec![item["id"].clone()]);
    assert!(again["state"].is_null(), "a known id changes nothing");

    let mut junk = item.clone();
    junk["payload"] = json!(base64url_encode(b"junk"));
    let skipped = world.items("b1", vec![junk]);
    assert_eq!(
        codes(&skipped),
        Vec::<String>::new(),
        "the id is known: no parsing"
    );

    let mut renamed = item.clone();
    renamed["id"] = json!("another-id");
    let reopened = world.items("b1", vec![renamed]);
    assert!(texts(&reopened).is_empty());
    assert_eq!(list(&reopened, "taken"), &vec![json!("another-id")]);
    world.finish();
}

#[test]
fn a_thread_falls_back_to_a_suite_every_device_holds() {
    let pq = json!({
        "current_suite": "mls-pq-1",
        "tickets": { "suites": ["mls-pq-1", "mls-1"], "per_suite": 1, "last_resort": 1, "refill_below": 1 },
    });
    let mut strict = pq.clone();
    strict["require_suite"] = json!("mls-pq-1");
    let mut world = World::new(
        "suite-downgrade",
        &[
            ("a1", "alice", strict),
            ("a2", "alice", pq),
            ("b1", "bob", small_options()),
        ],
    );
    world.introduce();
    let refused = world.send("a1", "bob", "post-quantum only");
    assert_eq!(codes(&refused), ["suite_mismatch"]);
    assert!(list(&refused, "put").is_empty());

    let sent = world.send("a2", "bob", "fallback");
    let downgraded = notices(&sent, "suite_downgraded");
    assert_eq!(downgraded.len(), 1);
    assert_eq!(downgraded[0]["suite"], "mls-1");
    assert_eq!(downgraded[0]["current"], "mls-pq-1");
    let joined = world.deliver("b1");
    assert_eq!(texts(&joined), ["fallback"]);
    assert_eq!(notices(&joined, "thread_ready")[0]["suite"], "mls-1");
    assert_eq!(texts(&world.deliver("a1")), ["fallback"]);
    world.finish();
}
