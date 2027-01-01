#![cfg(all(feature = "test-utils", feature = "seal"))]
//! the shared sealed chat scenarios (`fixtures/scenarios/chat/sealed`): every message is sealed by
//! the real seal manager and only ciphertext crosses the loopback network.

use std::{fs, path::Path};

use haruspex::testing::peer::{
    build_sealed_peer_world, cast_key, parse_scenario, vary_scenario, CastName, Scenario,
    ScenarioStepper,
};
use serde_json::json;

#[tokio::test]
async fn sealed_chat_scenarios() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/scenarios");
    let mut paths: Vec<_> = ["chat/sealed", "relay/sealed"]
        .into_iter()
        .flat_map(|folder| fs::read_dir(dir.join(folder)).unwrap())
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .filter(|path| {
            // `HARUSPEX_SCENARIO=<part of a name>` runs only the matching scenarios.
            std::env::var("HARUSPEX_SCENARIO").map_or(true, |only| {
                path.file_stem()
                    .is_some_and(|stem| stem.to_string_lossy().contains(only.as_str()))
            })
        })
        .collect();
    paths.sort();
    assert!(!paths.is_empty(), "no sealed chat scenarios");
    let mut failures = Vec::new();
    for path in paths {
        let text = fs::read_to_string(&path).unwrap();
        let scenario =
            parse_scenario(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        let name = scenario.name.clone();
        assert_eq!(path.file_stem().unwrap().to_str().unwrap(), name);
        let mut runs = vec![(name.clone(), scenario.clone())];
        for variation in scenario.variations_to_run() {
            let label = format!("{name} [{}]", variation.name);
            match variation.unsupported {
                Some(reason) => println!("{label} | skipped: {reason}"),
                None => match vary_scenario(&text, variation.name) {
                    Ok(Ok(varied)) => runs.push((label, varied)),
                    Ok(Err(reason)) => println!("{label} | skipped: {reason}"),
                    Err(error) => failures.push(format!("{label}: {error}")),
                },
            }
        }
        for (label, scenario) in runs {
            let failure = scenario.judge(run(&scenario).await);
            println!("{label} | {}", failure.as_deref().unwrap_or("passing"));
            failures.extend(failure.map(|failure| format!("{label}: {failure}")));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

async fn run(scenario: &Scenario) -> Option<String> {
    let world = match build_sealed_peer_world(scenario).await {
        Ok(world) => world,
        Err(error) => return Some(format!("setup: {error}")),
    };
    let mut stepper = ScenarioStepper::new(scenario, &world);
    loop {
        match stepper.next().await {
            Ok(Some(step)) if !step.ok => {
                break Some(format!("step {}: {}", step.index, step.message.unwrap()));
            }
            Ok(Some(_)) => {}
            Ok(None) => break None,
            Err(error) => break Some(error.to_string()),
        }
    }
}

#[tokio::test]
async fn chat_edits_and_removals_round_trip_over_bridge() {
    let scenario = parse_scenario(
        r#"{"name":"chat-mutations","cast":["nancy","sluggo"],"steps":[
            {"peer":"nancy","do":"addFriend","args":{"to":"sluggo"}},
            {"settle":true},
            {"peer":"sluggo","do":"acceptRequest","args":{"from":"nancy"}},
            {"settle":true}
        ]}"#,
    )
    .unwrap();
    let world = build_sealed_peer_world(&scenario).await.unwrap();
    let mut setup = ScenarioStepper::new(&scenario, &world);
    while let Some(step) = setup.next().await.unwrap() {
        assert!(step.ok, "{}", step.message.unwrap_or_default());
    }
    let nancy = world.peer(CastName::Nancy).unwrap();
    let sluggo = world.peer(CastName::Sluggo).unwrap();
    let opened = nancy
        .bridge(json!({
            "method": "chat_open",
            "params": {"friend": cast_key(CastName::Sluggo)}
        }))
        .await
        .unwrap();
    assert_eq!(opened["ok"], true, "{opened}");
    let thread = opened["value"].as_str().unwrap();
    let sent = nancy
        .bridge(json!({
            "method": "chat_send",
            "params": {"thread": thread, "text": "first"}
        }))
        .await
        .unwrap();
    assert_eq!(sent["ok"], true, "{sent}");
    let message = sent["value"].as_str().unwrap();
    world.settle().await.unwrap();
    let received = sluggo
        .bridge(json!({
            "method": "chat_messages",
            "params": {"thread": thread, "limit": 50}
        }))
        .await
        .unwrap();
    assert_eq!(received["ok"], true, "{received}");
    assert_eq!(received["value"]["items"][0]["text"], "first", "{received}");

    for revision in 1..=10 {
        // each hello and ciphertext frame shares the same per-device ingress window.
        if revision % 3 == 1 {
            world.clock.advance(60_001).unwrap();
            world.settle().await.unwrap();
        }
        let edited = nancy
            .bridge(json!({
                "method": "chat_edit",
                "params": {
                    "thread": thread,
                    "message": message,
                    "text": format!("revision {revision}")
                }
            }))
            .await
            .unwrap();
        assert_eq!(edited["ok"], true, "{edited}");
        world.settle().await.unwrap();
        let page = sluggo
            .bridge(json!({
                "method": "chat_messages",
                "params": {"thread": thread, "limit": 1}
            }))
            .await
            .unwrap();
        assert_eq!(
            page["value"]["items"][0]["edited"]["count"], revision,
            "{page}"
        );
    }
    let outbox = nancy
        .bridge(json!({
            "method": "outboxList",
            "params": {"kind": "chat-message", "limit": 50}
        }))
        .await
        .unwrap();
    assert_eq!(outbox["value"]["items"].as_array().unwrap().len(), 11);

    let refused = nancy
        .bridge(json!({
            "method": "chat_edit",
            "params": {"thread": thread, "message": message, "text": "revision 11"}
        }))
        .await
        .unwrap();
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["error"]["code"], "limit_reached");
    let after_refusal = nancy
        .bridge(json!({
            "method": "outboxList",
            "params": {"kind": "chat-message", "limit": 50}
        }))
        .await
        .unwrap();
    assert_eq!(
        after_refusal["value"]["items"].as_array().unwrap().len(),
        11
    );

    let non_author = sluggo
        .bridge(json!({
            "method": "chat_edit",
            "params": {"thread": thread, "message": message, "text": "forged"}
        }))
        .await
        .unwrap();
    assert_eq!(non_author["ok"], false, "{non_author}");
    assert_eq!(non_author["error"]["code"], "not_found");

    world.settle().await.unwrap();
    let delivery_outbox = nancy
        .bridge(json!({
            "method": "outboxList",
            "params": {"kind": "chat-message", "limit": 50}
        }))
        .await
        .unwrap();
    let page = sluggo
        .bridge(json!({
            "method": "chat_messages",
            "params": {"thread": thread, "limit": 50}
        }))
        .await
        .unwrap();
    assert_eq!(page["ok"], true, "{page}");
    let item = &page["value"]["items"][0];
    assert_eq!(
        item["text"], "revision 10",
        "page={page}, outbox={delivery_outbox}"
    );
    assert_eq!(item["edited"]["count"], 10);
    let threads = sluggo
        .bridge(json!({"method": "chat_threads", "params": {}}))
        .await
        .unwrap();
    assert_eq!(threads["value"][0]["unread"], 1);

    let removed = nancy
        .bridge(json!({
            "method": "chat_remove",
            "params": {"thread": thread, "message": message}
        }))
        .await
        .unwrap();
    assert_eq!(removed["ok"], true, "{removed}");
    world.settle().await.unwrap();
    let page = sluggo
        .bridge(json!({
            "method": "chat_messages",
            "params": {"thread": thread, "limit": 50}
        }))
        .await
        .unwrap();
    let item = &page["value"]["items"][0];
    assert_eq!(item["text"], "");
    assert_eq!(item["deleted"]["scope"], "everyone");
    let threads = sluggo
        .bridge(json!({"method": "chat_threads", "params": {}}))
        .await
        .unwrap();
    assert_eq!(threads["value"][0]["unread"], 0);
}

#[tokio::test]
async fn chat_hide_is_local_and_never_reaches_the_other_identity() {
    let scenario = parse_scenario(
        r#"{"name":"chat-local-hide","cast":["nancy","sluggo"],"steps":[
            {"peer":"nancy","do":"addFriend","args":{"to":"sluggo"}},
            {"settle":true},
            {"peer":"sluggo","do":"acceptRequest","args":{"from":"nancy"}},
            {"settle":true}
        ]}"#,
    )
    .unwrap();
    let world = build_sealed_peer_world(&scenario).await.unwrap();
    let mut setup = ScenarioStepper::new(&scenario, &world);
    while let Some(step) = setup.next().await.unwrap() {
        assert!(step.ok, "{}", step.message.unwrap_or_default());
    }
    let nancy = world.peer(CastName::Nancy).unwrap();
    let sluggo = world.peer(CastName::Sluggo).unwrap();
    let opened = nancy
        .bridge(json!({
            "method": "chat_open",
            "params": {"friend": cast_key(CastName::Sluggo)}
        }))
        .await
        .unwrap();
    let thread = opened["value"].as_str().unwrap();
    let sent = nancy
        .bridge(json!({
            "method": "chat_send",
            "params": {"thread": thread, "text": "keep this remotely"}
        }))
        .await
        .unwrap();
    let message = sent["value"].as_str().unwrap();
    world.settle().await.unwrap();

    let page = nancy
        .bridge(json!({
            "method": "chat_messages",
            "params": {"thread": thread, "limit": 1}
        }))
        .await
        .unwrap();
    let item = &page["value"]["items"][0];
    assert_eq!(item["status"], "delivered");
    let mark = sluggo
        .bridge(json!({
            "method": "chat_mark_read",
            "params": {"thread": thread, "upTo": {"at": item["sentAt"], "id": message}}
        }))
        .await
        .unwrap();
    assert_eq!(mark["ok"], true, "{mark}");
    world.settle().await.unwrap();
    let page = nancy
        .bridge(json!({
            "method": "chat_messages",
            "params": {"thread": thread, "limit": 1}
        }))
        .await
        .unwrap();
    assert_eq!(page["value"]["items"][0]["status"], "read");

    let hidden = nancy
        .bridge(json!({
            "method": "chat_hide",
            "params": {"thread": thread, "message": message}
        }))
        .await
        .unwrap();
    assert_eq!(hidden["ok"], true, "{hidden}");
    world.settle().await.unwrap();

    let local = nancy
        .bridge(json!({
            "method": "chat_messages",
            "params": {"thread": thread, "limit": 50}
        }))
        .await
        .unwrap();
    assert_eq!(local["value"]["items"][0]["deleted"]["scope"], "me");
    let remote = sluggo
        .bridge(json!({
            "method": "chat_messages",
            "params": {"thread": thread, "limit": 50}
        }))
        .await
        .unwrap();
    assert_eq!(remote["value"]["items"][0]["text"], "keep this remotely");
    assert!(remote["value"]["items"][0].get("deleted").is_none());

    world.network.set_online(cast_key(CastName::Sluggo), false);
    let queued = nancy
        .bridge(json!({
            "method": "chat_send",
            "params": {"thread": thread, "text": "still travels"}
        }))
        .await
        .unwrap();
    assert_eq!(queued["ok"], true, "{queued}");
    world.settle().await.unwrap();
    let cleared = nancy
        .bridge(json!({"method": "chat_clear", "params": {"thread": thread}}))
        .await
        .unwrap();
    assert_eq!(cleared, json!({"ok": true, "value": null}));
    world.network.set_online(cast_key(CastName::Sluggo), true);
    world.clock.advance(60_001).unwrap();
    world.settle().await.unwrap();
    for (peer, expected) in [(nancy, ""), (sluggo, "still travels")] {
        let page = peer
            .bridge(json!({
                "method": "chat_messages",
                "params": {"thread": thread, "limit": 5}
            }))
            .await
            .unwrap();
        let item = page["value"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == queued["value"])
            .unwrap();
        assert_eq!(item["text"], expected, "{page}");
        if expected.is_empty() {
            assert_eq!(item["deleted"]["scope"], "me");
            assert!(item.get("status").is_none());
        }
    }
}
