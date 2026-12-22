#![cfg(feature = "test-utils")]

use std::{collections::BTreeSet, fs, path::Path};

use haruspex::testing::peer::{build_peer_world, parse_scenario, ScenarioError, ScenarioStepper};

const TARGET: &[&str] = &[
    "blocked-peer",
    "connect",
    "declined",
    "expired",
    "friend-request",
    "tampered-deadline-dropped",
    "unsigned-request-dropped",
];

const ALSO_PASSING: &[&str] = &[
    "block-declines-pending",
    "blocked-then-unblocked",
    "offline-request-via-relay",
    "previous-peer",
    "request-offline-retry",
    "stranger-friend-request-still-evaluated",
    "vouchedby-claim-is-display-only",
];

const EXPECTED_UNIMPLEMENTED: &[(&str, &str)] = &[
    ("arrival-flushes-outbox", "restart is not implemented"),
    (
        "blocked-peer-costs-nothing",
        r#"expected {"findings":["reachability_dropped"]"#,
    ),
    (
        "clock-jump-sends-one-round",
        r#"expected {"dials":{"sluggo":1}}"#,
    ),
    (
        "default-is-friends",
        r#"expected {"reachability":"friends"}"#,
    ),
    (
        "duplicate-copies-deduped",
        r#"expected {"requests":{"incoming":{"$length":1}}}"#,
    ),
    (
        "friend-name-from-card",
        r#"expected {"friends":[{"alias":null,"name":"oona goosepimple""#,
    ),
    (
        "friends-only-relay-put-from-stranger-dropped",
        "command not implemented: probe",
    ),
    (
        "goes-stale-after-timeout",
        r#"expected {"friends":[{"peer":"sluggo","presence":"online"}]}"#,
    ),
    (
        "nobody-answers-no-one",
        "command not implemented: setReachability",
    ),
    (
        "nobody-drops-pushed-outcome-for-own-request",
        r#"expected {"dials":{"sluggo":1},"findings":["reachability_dropped"]"#,
    ),
    (
        "nobody-pull-empty-closes",
        r#"expected {"dials":{"rollo":1},"findings":{"$length":0}}"#,
    ),
    (
        "nobody-pull-without-feature-advertisement",
        "command not implemented: probe",
    ),
    (
        "nobody-pulls-held-outcome-from-configured-relay",
        "command not implemented: setReachability",
    ),
    (
        "presence-hidden-from-stranger",
        r#"expected {"friends":[{"peer":"sluggo","presence":"online"}]"#,
    ),
    (
        "presence-nobody-setting",
        "command not implemented: setPresenceAudience",
    ),
    (
        "presence-visible-to-friends",
        r#"expected {"audience":"friends","friends":[{"peer":"sluggo","presence":"online""#,
    ),
    ("rate-limit-drops-flood", "command not implemented: probe"),
    (
        "relay-cannot-extend-deadline",
        r#"expected {"findings":["friend_statement_expired"]"#,
    ),
    (
        "relay-cannot-forge",
        r#"expected {"findings":["friend_proof_invalid"]"#,
    ),
    (
        "relay-refuses-stranger",
        r#"expected {"findings":["relay_refused"]"#,
    ),
    (
        "relay-stops-retry-after-ack",
        r#"expected {"dials":{"sluggo":1}}"#,
    ),
    (
        "second-relay-delivers-when-first-is-gone",
        r#"expected {"requests":{"incoming":[{"from":"nancy","status":"pending"}]}}"#,
    ),
    (
        "stranger-hello-gets-silence",
        "command not implemented: probe",
    ),
    (
        "tags-and-alias-survive-restart",
        "command not implemented: setAlias",
    ),
];

#[tokio::test]
async fn shared_peer_scenarios() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/scenarios");
    let mut paths: Vec<_> = fs::read_dir(fixtures)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    paths.sort();
    let mut classified = BTreeSet::new();
    for name in TARGET
        .iter()
        .chain(ALSO_PASSING)
        .copied()
        .chain(EXPECTED_UNIMPLEMENTED.iter().map(|(name, _)| *name))
    {
        assert!(classified.insert(name), "scenario classified twice: {name}");
    }
    println!("scenario | status | first failure");
    let mut discrepancies = Vec::new();
    for path in paths {
        let scenario = parse_scenario(&fs::read_to_string(&path).unwrap())
            .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        let name = scenario.name.as_str();
        assert_eq!(path.file_stem().unwrap().to_str(), Some(name));
        let world = build_peer_world(&scenario).await.unwrap();
        let mut stepper = ScenarioStepper::new(&scenario, &world);
        let failure = loop {
            match stepper.next().await {
                Ok(Some(step)) if !step.ok => break step.message,
                Ok(Some(_)) => {}
                Ok(None) => break None,
                Err(ScenarioError::Adapter(reason)) if reason == "restart is not implemented" => {
                    break Some(reason);
                }
                Err(error) => panic!("{name}: {error}"),
            }
        };
        println!(
            "{name} | {} | {}",
            if failure.is_some() {
                "not passing"
            } else {
                "passing"
            },
            failure.as_deref().unwrap_or("-")
        );
        let expected = EXPECTED_UNIMPLEMENTED
            .iter()
            .find(|(entry, _)| *entry == name);
        match (classified.remove(name), expected, failure) {
            (true, None, None) => {}
            (true, Some((_, reason)), Some(error)) if error.starts_with(reason) => {}
            (_, _, failure) => {
                discrepancies.push(format!("{name}: {failure:?} (expected {expected:?})"))
            }
        }
    }
    assert!(classified.is_empty(), "missing fixtures: {classified:?}");
    assert!(discrepancies.is_empty(), "{}", discrepancies.join("\n"));
}
