//! recorded transcripts: mls is not deterministic from a seed, so the shared fixtures in
//! `rust/fixtures/seal` are conversations recorded once (every envelope, plus each receiving
//! device's state right after it made its ticket) and replayed by every implementation: restore
//! the device, open each envelope in order, expect the recorded result. changed copies of
//! envelopes (mutations) must fail with the recorded typed reason.
//!
//! `SEAL_WRITE_FIXTURES=1 cargo test --features test-utils --test transcript` rewrites them.

use std::collections::BTreeMap;
use std::path::PathBuf;

use haruspex_seal_poc::seal::suite::LIBRARY;
use haruspex_seal_poc::seal::testing::{allowed, device};
use haruspex_seal_poc::seal::{Device, DeviceRef, Envelope, Opened, SealError};
use serde_json::{json, Value};

const SUITES: [&str; 2] = ["mls-1", "mls-pq-1"];
const THREAD: &[u8] = b"thread-0001";
const NOW: u64 = 1_000;

fn path(suite: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join(format!("../rust/fixtures/seal/transcript-{suite}.json"))
}

fn expectation(result: &Result<Opened, SealError>, names: &BTreeMap<String, String>) -> Value {
    match result {
        Ok(Opened::Joined { suite, .. }) => json!({ "ok": "joined", "suite": suite }),
        Ok(Opened::Message {
            content_type,
            bytes,
            sender,
            ..
        }) => json!({
            "ok": "message",
            "content_type": content_type,
            "text": String::from_utf8_lossy(bytes),
            "sender": names[&sender.device],
        }),
        Ok(Opened::Commit { epoch, .. }) => json!({ "ok": "commit", "epoch": epoch }),
        Ok(Opened::Removed { .. }) => json!({ "ok": "removed" }),
        Ok(_) => panic!("unexpected result"),
        Err(error) => json!({ "error": error.code() }),
    }
}

fn open_bytes(device: &Device, bytes: &[u8], allowed: &[DeviceRef]) -> Result<Opened, SealError> {
    Envelope::from_bytes(bytes).and_then(|envelope| device.open(&envelope, allowed, NOW))
}

/// the mutated copies of an application envelope: a flipped bit in the header, the body start,
/// middle and end, an unknown suite and another thread.
fn mutations(envelope: &Envelope) -> Vec<(String, Vec<u8>)> {
    let bytes = envelope.to_bytes();
    let body_start = bytes.len() - envelope.body.len();
    let mut out = Vec::new();
    for (name, at) in [
        ("flip a bit in the suite", 3usize),
        ("flip a bit at the start of the sealed body", body_start),
        (
            "flip a bit in the middle of the sealed body",
            body_start + envelope.body.len() / 2,
        ),
        ("flip a bit at the end of the sealed body", bytes.len() - 1),
    ] {
        let mut flipped = bytes.clone();
        flipped[at] ^= 1;
        out.push((name.to_string(), flipped));
    }
    let mut unknown = envelope.clone();
    unknown.suite = "mls-9".into();
    out.push(("an unknown suite".into(), unknown.to_bytes()));
    let mut other = envelope.clone();
    other.thread = b"thread-0002".to_vec();
    out.push(("another thread".into(), other.to_bytes()));
    out
}

fn generate(suite: &str) -> Value {
    let (a1, a2, b1) = (device(1, "alice"), device(2, "alice"), device(3, "bob"));
    let everyone = allowed(&[&a1, &a2, &b1]);
    let devices = [
        ("alice-1", 1u8, "alice", &a1),
        ("alice-2", 2, "alice", &a2),
        ("bob-1", 3, "bob", &b1),
    ];
    let names: BTreeMap<String, String> = devices
        .iter()
        .map(|(name, _, _, d)| (d.device_ref().device.clone(), name.to_string()))
        .collect();

    a1.create_thread(suite, THREAD, NOW).unwrap();
    let tickets = [a2.ticket(suite).unwrap(), b1.ticket(suite).unwrap()];
    let initial = json!({ "alice-2": hex::encode(a2.export_state()), "bob-1": hex::encode(b1.export_state()) });
    let added = a1.add_devices(THREAD, &tickets, &everyone).unwrap();

    let mut steps = Vec::new();
    let mut record = |name: &str, envelope: &Envelope, receivers: &[(&str, &Device)]| {
        let mut expect = serde_json::Map::new();
        let mut attached = Vec::new();
        for (who, receiver) in receivers {
            // failing opens must leave the state untouched, so the real open still works after them
            if envelope.kind == haruspex_seal_poc::seal::EnvelopeKind::Application
                && *who == "bob-1"
            {
                for (label, bytes) in mutations(envelope) {
                    let result = open_bytes(receiver, &bytes, &everyone);
                    let code = result.as_ref().expect_err("a mutation must fail").code();
                    attached.push(json!({ "name": label, "device": who, "envelope": hex::encode(bytes), "error": code }));
                }
            }
            expect.insert(
                who.to_string(),
                expectation(&receiver.open(envelope, &everyone, NOW), &names),
            );
        }
        steps.push(json!({
            "name": name,
            "envelope": hex::encode(envelope.to_bytes()),
            "now": NOW,
            "expect": expect,
            "mutations": attached,
        }));
    };

    record(
        "welcome",
        &added.welcome,
        &[("alice-2", &a2), ("bob-1", &b1)],
    );
    record(
        "alice-1 sends a chat message",
        &a1.seal(THREAD, "haruspex:chat", b"hello from alice-1")
            .unwrap(),
        &[("alice-2", &a2), ("bob-1", &b1)],
    );
    record(
        "bob-1 answers in an app namespace",
        &b1.seal(THREAD, "myapp:playlist-share", b"a playlist")
            .unwrap(),
        &[("alice-2", &a2)],
    );
    record(
        "alice-1 rotates its keys",
        &a1.rotate(THREAD, NOW + 1).unwrap(),
        &[("alice-2", &a2), ("bob-1", &b1)],
    );
    record(
        "alice-1 removes alice-2",
        &a1.remove_device(THREAD, a2.device_ref()).unwrap(),
        &[("alice-2", &a2), ("bob-1", &b1)],
    );
    record(
        "alice-1 sends after the removal",
        &a1.seal(THREAD, "haruspex:chat", b"after the removal")
            .unwrap(),
        &[("alice-2", &a2), ("bob-1", &b1)],
    );

    json!({
        "format": 1,
        "suite": suite,
        "library": LIBRARY,
        "thread": hex::encode(THREAD),
        "devices": devices.iter().map(|(name, seed, identity, d)| {
            (name.to_string(), json!({ "identity": identity, "seed": hex::encode([*seed; 32]), "device": d.device_ref().device }))
        }).collect::<serde_json::Map<_, _>>(),
        "initial_state": initial,
        "steps": steps,
    })
}

/// replays a transcript with this implementation and compares every recorded result.
fn replay(transcript: &Value) {
    let devices = transcript["devices"].as_object().unwrap();
    let allowed_list: Vec<DeviceRef> = devices
        .values()
        .map(|d| {
            DeviceRef::new(
                d["identity"].as_str().unwrap(),
                d["device"].as_str().unwrap(),
            )
        })
        .collect();
    let names: BTreeMap<String, String> = devices
        .iter()
        .map(|(name, d)| (d["device"].as_str().unwrap().to_string(), name.clone()))
        .collect();
    let restored: BTreeMap<String, Device> = transcript["initial_state"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(name, state)| {
            let seed: [u8; 32] = hex::decode(devices[name]["seed"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            let device =
                Device::from_seed(&seed, devices[name]["identity"].as_str().unwrap()).unwrap();
            device
                .import_state(&hex::decode(state.as_str().unwrap()).unwrap())
                .unwrap();
            (name.clone(), device)
        })
        .collect();

    for step in transcript["steps"].as_array().unwrap() {
        let label = step["name"].as_str().unwrap();
        let bytes = hex::decode(step["envelope"].as_str().unwrap()).unwrap();
        for mutation in step["mutations"].as_array().unwrap() {
            let receiver = &restored[mutation["device"].as_str().unwrap()];
            let changed = hex::decode(mutation["envelope"].as_str().unwrap()).unwrap();
            let result = open_bytes(receiver, &changed, &allowed_list);
            assert_eq!(
                result
                    .expect_err("a changed envelope must fail closed")
                    .code(),
                mutation["error"].as_str().unwrap(),
                "{label}: {}",
                mutation["name"]
            );
        }
        for (who, expected) in step["expect"].as_object().unwrap() {
            let result = open_bytes(&restored[who], &bytes, &allowed_list);
            assert_eq!(expectation(&result, &names), *expected, "{label}: {who}");
        }
    }
}

#[test]
fn recorded_transcripts_replay() {
    for suite in SUITES {
        if std::env::var("SEAL_WRITE_FIXTURES").is_ok() {
            let text = serde_json::to_string_pretty(&generate(suite)).unwrap() + "\n";
            std::fs::write(path(suite), text).unwrap();
        }
        let text = std::fs::read_to_string(path(suite))
            .unwrap_or_else(|_| panic!("missing fixture; run with SEAL_WRITE_FIXTURES=1 once"));
        let transcript: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            transcript["library"], LIBRARY,
            "the fixture was recorded by another library generation: re-record it"
        );
        replay(&transcript);
    }
}

fn read(suite: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path(suite)).unwrap()).unwrap()
}

/// the replay must notice a damaged fixture, otherwise a green replay proves nothing.
#[test]
fn a_damaged_fixture_fails_the_replay() {
    for suite in SUITES {
        // a wrong expectation
        let mut wrong = read(suite);
        wrong["steps"][1]["expect"]["bob-1"]["text"] = json!("not what was sent");
        assert!(
            std::panic::catch_unwind(|| replay(&wrong)).is_err(),
            "{suite}: a wrong expectation"
        );

        // one flipped bit in a recorded envelope
        let mut flipped = read(suite);
        let hex_text = flipped["steps"][1]["envelope"]
            .as_str()
            .unwrap()
            .to_string();
        let mut bytes = hex::decode(hex_text).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 1;
        flipped["steps"][1]["envelope"] = json!(hex::encode(bytes));
        assert!(
            std::panic::catch_unwind(|| replay(&flipped)).is_err(),
            "{suite}: a flipped bit"
        );

        // a mutation that is recorded as failing but is in fact the original envelope
        let mut passing = read(suite);
        let original = passing["steps"][1]["envelope"].clone();
        passing["steps"][1]["mutations"][0]["envelope"] = original;
        assert!(
            std::panic::catch_unwind(|| replay(&passing)).is_err(),
            "{suite}: an unchanged envelope is not a mutation"
        );
    }
}
