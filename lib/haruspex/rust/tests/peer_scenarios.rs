#![cfg(feature = "test-utils")]

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

use haruspex::{
    protocol::{negotiate, Features},
    testing::peer::{build_peer_world, parse_scenario, Scenario, ScenarioStepper},
    version::{evaluate_peer, Verdict},
};

const PASSING: &[&str] = &[
    "arrival-flushes-outbox",
    "avatar-at-cap-delivered",
    "avatar-fetched-from-friend",
    "avatar-hash-mismatch-dropped",
    "avatar-refused-to-stranger",
    "block-declines-pending",
    "blocked-peer-costs-nothing",
    "blocked-peer",
    "blocked-then-unblocked",
    "clock-jump-sends-one-round",
    "connect",
    "declined",
    "default-is-friends",
    "deprecated-version-warns",
    "duplicate-copies-deduped",
    "expired",
    "friend-name-from-card",
    "friend-request",
    "friends-only-relay-put-from-stranger-dropped",
    "goes-stale-after-timeout",
    "nobody-answers-no-one",
    "nobody-drops-pushed-outcome-for-own-request",
    "nobody-pull-empty-closes",
    "nobody-pull-without-feature-advertisement",
    "nobody-pulls-held-outcome-from-configured-relay",
    "offline-request-via-relay",
    "older-and-newer-interoperate-both-ways",
    "presence-hidden-from-stranger",
    "presence-nobody-setting",
    "presence-visible-to-friends",
    "previous-peer",
    "profile-edit-reaches-friend",
    "profile-ext-namespaces-independent",
    "profile-hidden-from-stranger",
    "rate-limit-drops-flood",
    "relay-cannot-extend-deadline",
    "relay-cannot-forge",
    "relay-refuses-stranger",
    "relay-stops-retry-after-ack",
    "request-offline-retry",
    "retired-version-refused-with-notice",
    "second-relay-delivers-when-first-is-gone",
    "stranger-friend-request-still-evaluated",
    "stranger-hello-gets-silence",
    "tags-and-alias-survive-restart",
    "tampered-deadline-dropped",
    "unknown-agent-allowed-by-default",
    "unsigned-request-dropped",
    "vouchedby-claim-is-display-only",
];

const SKIPPED: &[(&str, &str)] = &[
    ("avatar-syncs-to-sibling", "requires sibling device sync"),
    ("profile-syncs-to-sibling", "requires sibling device sync"),
];

#[tokio::test]
async fn shared_peer_scenarios() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/scenarios");
    let mut paths: Vec<_> = ["", "avatar", "profile", "version"]
        .into_iter()
        .flat_map(|dir| fs::read_dir(fixtures.join(dir)).unwrap())
        .map(|entry| entry.unwrap())
        .filter(|entry| {
            entry.file_type().unwrap().is_file()
                && Path::new(&entry.file_name())
                    .extension()
                    .is_some_and(|ext| ext == "json")
        })
        .map(|entry| entry.path())
        .collect();
    paths.sort();
    let mut passing: BTreeSet<_> = PASSING.iter().copied().collect();
    let mut skipped: BTreeMap<_, _> = SKIPPED.iter().copied().collect();
    assert_eq!(passing.len(), PASSING.len(), "duplicate passing scenario");
    assert_eq!(skipped.len(), SKIPPED.len(), "duplicate skipped scenario");
    println!("scenario | status | first failure or skip reason");
    let mut discrepancies = Vec::new();
    for path in paths {
        let stem = path.file_stem().unwrap().to_str().unwrap();
        if let Some(reason) = skipped.remove(stem) {
            println!("{stem} | skipped | {reason}");
            continue;
        }
        let scenario = parse_scenario(&fs::read_to_string(&path).unwrap())
            .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        let name = scenario.name.as_str();
        assert_eq!(stem, name);
        let world = build_peer_world(&scenario).await.unwrap();
        let mut stepper = ScenarioStepper::new(&scenario, &world);
        let failure = loop {
            match stepper.next().await {
                Ok(Some(step)) if !step.ok => {
                    break Some(format!("step {}: {}", step.index, step.message.unwrap()))
                }
                Ok(Some(_)) => {}
                Ok(None) => break check_declared_releases(&scenario).err(),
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
        if !passing.remove(name) || failure.is_some() {
            discrepancies.push(format!("{name}: {failure:?}"));
        }
    }
    assert!(passing.is_empty(), "missing passing fixtures: {passing:?}");
    assert!(skipped.is_empty(), "missing skipped fixtures: {skipped:?}");
    assert!(discrepancies.is_empty(), "{}", discrepancies.join("\n"));
}

fn check_declared_releases(scenario: &Scenario) -> Result<(), String> {
    for (name, setup) in scenario.peers.iter().flatten() {
        let Some(expected) = &setup.notice else {
            continue;
        };
        let policy = scenario
            .policy
            .as_ref()
            .ok_or("declared release notice requires a policy")?;
        let features = setup
            .features
            .iter()
            .flatten()
            .map(|(name, version)| Ok((name.clone(), u32::try_from(*version)?)))
            .collect::<Result<Features, std::num::TryFromIntError>>()
            .map_err(|error| error.to_string())?;
        let verdict = evaluate_peer(
            setup.agent.as_ref(),
            &negotiate(Some(&features), Some(&features)),
            policy,
        );
        let actual = match verdict {
            Verdict::Unknown { .. } | Verdict::Ok => serde_json::json!({"kind": "ok"}),
            Verdict::Deprecated { .. } => serde_json::json!({"kind": "deprecated"}),
            Verdict::UpdateRequired { min, .. } => {
                serde_json::json!({"kind": "update-required", "min": min})
            }
        };
        if !expected
            .iter()
            .all(|(key, value)| actual.get(key) == Some(value))
        {
            return Err(format!(
                "{name:?}: expected release notice {expected:?}, got {actual}"
            ));
        }
    }
    Ok(())
}
