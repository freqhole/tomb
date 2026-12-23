#![cfg(feature = "test-utils")]

use std::{fs, path::Path};

use haruspex::{
    peer::PeerBridge,
    testing::peer::{build_peer_world, cast_key, parse_scenario, CastName, ScenarioStepper},
};
use serde_json::{json, Value};

fn fixture(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures/peer")
        .join(name);
    serde_json::from_str(&fs::read_to_string(&path).unwrap())
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

// the shared calls run in order on nancy after the setup scenario; the final snapshot must equal
// snapshot.json. the typescript remote peer test reads the same files.
#[tokio::test]
async fn bridge_fixtures_match_a_scenario_run() {
    let setup = fixture("setup.json");
    let scenario = parse_scenario(&setup.to_string()).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &world);
    while let Some(step) = stepper.next().await.unwrap() {
        assert!(
            step.ok,
            "setup step {} failed: {:?}",
            step.index, step.message
        );
    }
    let nancy = world.peer(CastName::Nancy).unwrap();
    let mut mismatches = Vec::new();
    let calls = fixture("calls.json");
    let device_calls = fixture("device-calls.json");
    for call in calls
        .as_array()
        .unwrap()
        .iter()
        .chain(device_calls["unconfiguredCalls"].as_array().unwrap())
    {
        let reply = nancy.bridge(call["request"].clone()).await.unwrap();
        world.settle().await.unwrap();
        if reply != call["reply"] {
            mismatches.push(format!("{}\n  got {reply}", call["request"]));
        }
    }
    let snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    let expected = json!({ "ok": true, "value": fixture("snapshot.json") });
    if snapshot != expected {
        let keys: Vec<_> = CastName::ALL
            .iter()
            .map(|name| {
                format!(
                    "{} {}",
                    name.as_str(),
                    cast_key(*name).canonical_text().unwrap()
                )
            })
            .collect();
        mismatches.push(format!(
            "snapshot\n{}\ncast keys:\n{}",
            serde_json::to_string_pretty(&snapshot["value"]).unwrap(),
            keys.join("\n")
        ));
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}

#[tokio::test]
async fn configured_device_calls_use_the_device_directory() {
    let suite = fixture("device-calls.json");
    let scenario = parse_scenario(&suite["setup"].to_string()).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    world.settle().await.unwrap();
    let peer = world.peer(CastName::Nancy).unwrap();
    for call in suite["calls"].as_array().unwrap() {
        assert_eq!(
            peer.bridge(call["request"].clone()).await.unwrap(),
            call["reply"],
            "{}",
            call["request"]
        );
    }
}

#[tokio::test]
async fn malformed_requests_reply_with_an_error() {
    let scenario =
        parse_scenario(r#"{ "name": "bridge-errors", "cast": ["nancy"], "steps": [] }"#).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    for request in [json!(null), json!({ "params": {} }), json!({ "method": 7 })] {
        let reply = nancy.bridge(request).await.unwrap();
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["error"]["code"], "bad_request");
    }
}

#[allow(dead_code)]
fn handle_is_send(bridge: &PeerBridge) {
    fn send<T: Send>(_: T) {}
    send(bridge.handle(Value::Null));
    send(bridge.call("snapshot", Value::Null));
}
