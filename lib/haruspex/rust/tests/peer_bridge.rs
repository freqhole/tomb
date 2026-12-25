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
    let settings = nancy
        .bridge(json!({ "method": "settings_get" }))
        .await
        .unwrap()["value"]
        .clone();
    let snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    let mut expected_snapshot = fixture("snapshot.json");
    expected_snapshot["settings"] = settings;
    let expected = json!({ "ok": true, "value": expected_snapshot });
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
async fn bridge_settings_methods_share_the_snapshot_and_enforce_locks() {
    let scenario = parse_scenario(
        r#"{
          "name": "bridge-settings",
          "cast": ["nancy"],
          "peers": {
            "nancy": {
              "reachability": "default",
              "locks": { "requests": { "value": "not_allowed", "reason": "a school account" } }
            }
          },
          "steps": []
        }"#,
    )
    .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    let settings = nancy
        .bridge(json!({ "method": "settings_get" }))
        .await
        .unwrap();
    assert_eq!(settings["ok"], true);
    assert_eq!(settings["value"]["requests"], "not_allowed");
    assert_eq!(
        settings["value"]["locks"]["requests"],
        json!({ "value": "not_allowed", "reason": "a school account" })
    );

    let refused = nancy
        .bridge(json!({
            "method": "settings_update",
            "params": { "patch": { "requests": "allowed" } },
        }))
        .await
        .unwrap();
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["error"]["code"], "locked");
    assert_eq!(refused["error"]["setting"], "requests");

    let updated = nancy
        .bridge(json!({
            "method": "settings_update",
            "params": { "patch": { "requests": "not_allowed", "presence": "nobody" } },
        }))
        .await
        .unwrap();
    assert_eq!(updated["ok"], true);
    let snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    assert_eq!(snapshot["value"]["settings"]["requests"], "not_allowed");
    assert_eq!(snapshot["value"]["settings"]["presence"], "nobody");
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
async fn bridge_group_commands_update_the_group_snapshot() {
    let scenario =
        parse_scenario(r#"{ "name": "bridge-groups", "cast": ["nancy"], "steps": [] }"#).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    let created = nancy
        .bridge(json!({
            "method": "groupCreate",
            "params": { "name": "garden", "options": { "description": "seed swap", "accent": 123 } },
        }))
        .await
        .unwrap();
    assert_eq!(created["ok"], true);
    assert!(created["value"].as_str().is_some());

    let snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    assert_eq!(
        snapshot["value"]["groups"]["owned"][0]["body"]["card"]["name"],
        "garden"
    );
    assert_eq!(
        snapshot["value"]["groups"]["owned"][0]["body"]["card"]["description"],
        "seed swap"
    );
    assert_eq!(
        snapshot["value"]["groups"]["owned"][0]["row"]["recordKind"],
        "peer_group"
    );
}

#[tokio::test]
async fn bridge_rejects_the_65th_owned_group() {
    let scenario =
        parse_scenario(r#"{ "name": "bridge-group-limit", "cast": ["nancy"], "steps": [] }"#)
            .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    for index in 0..64 {
        let reply = nancy
            .bridge(json!({
                "method": "groupCreate",
                "params": { "name": format!("garden {index}") },
            }))
            .await
            .unwrap();
        assert_eq!(reply["ok"], true);
    }

    let overflow = nancy
        .bridge(json!({
            "method": "groupCreate",
            "params": { "name": "overflow" },
        }))
        .await
        .unwrap();
    assert_eq!(
        overflow,
        json!({ "ok": false, "error": {
            "code": "limit_reached", "message": "groups limit reached (64 of 64)",
            "limit": "groups", "max": 64, "current": 64,
        } })
    );
}

#[tokio::test]
async fn bridge_refuses_a_friend_past_the_limit_and_reports_the_limits() {
    let scenario = parse_scenario(
        r#"{ "name": "bridge-friend-limit", "cast": ["nancy", "sluggo", "fritzi"],
            "peers": { "nancy": { "limits": { "friends": 1 } } },
            "steps": [
              { "peer": "nancy", "do": "addFriend", "args": { "to": "sluggo" } },
              { "settle": true },
              { "peer": "sluggo", "do": "acceptRequest", "args": { "from": "nancy" } },
              { "settle": true }
            ] }"#,
    )
    .unwrap();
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
    let reply = nancy
        .bridge(json!({
            "method": "addFriend",
            "params": { "to": cast_key(CastName::Fritzi).canonical_text().unwrap() },
        }))
        .await
        .unwrap();
    assert_eq!(
        reply,
        json!({ "ok": false, "error": {
            "code": "limit_reached", "message": "friends limit reached (1 of 1)",
            "limit": "friends", "max": 1, "current": 1,
        } })
    );
    let snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    assert_eq!(snapshot["value"]["limits"]["friends"], 1);
    assert_eq!(snapshot["value"]["limits"]["groups"], 64);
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
