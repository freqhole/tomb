#![cfg(feature = "test-utils")]

use std::{collections::BTreeSet, fs, path::Path};

use haruspex::testing::peer::{build_peer_world, parse_scenario, ScenarioError, ScenarioStepper};

const TARGET: &[&str] = &[
    "arrival-flushes-outbox",
    "blocked-peer",
    "clock-jump-sends-one-round",
    "connect",
    "declined",
    "expired",
    "friend-request",
    "friend-name-from-card",
    "goes-stale-after-timeout",
    "presence-hidden-from-stranger",
    "presence-nobody-setting",
    "presence-visible-to-friends",
    "tags-and-alias-survive-restart",
    "blocked-peer-costs-nothing",
    "default-is-friends",
    "friends-only-relay-put-from-stranger-dropped",
    "nobody-pulls-held-outcome-from-configured-relay",
    "nobody-answers-no-one",
    "nobody-drops-pushed-outcome-for-own-request",
    "nobody-pull-empty-closes",
    "nobody-pull-without-feature-advertisement",
    "rate-limit-drops-flood",
    "second-relay-delivers-when-first-is-gone",
    "stranger-hello-gets-silence",
    "tampered-deadline-dropped",
    "unsigned-request-dropped",
];

const ALSO_PASSING: &[&str] = &[
    "block-declines-pending",
    "blocked-then-unblocked",
    "duplicate-copies-deduped",
    "offline-request-via-relay",
    "previous-peer",
    "relay-cannot-extend-deadline",
    "relay-cannot-forge",
    "relay-refuses-stranger",
    "relay-stops-retry-after-ack",
    "request-offline-retry",
    "stranger-friend-request-still-evaluated",
    "vouchedby-claim-is-display-only",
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
    for name in TARGET.iter().chain(ALSO_PASSING).copied() {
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
        match (classified.remove(name), failure) {
            (true, None) => {}
            (_, failure) => discrepancies.push(format!("{name}: {failure:?}")),
        }
    }
    assert!(classified.is_empty(), "missing fixtures: {classified:?}");
    assert!(discrepancies.is_empty(), "{}", discrepancies.join("\n"));
}
