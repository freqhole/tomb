#![cfg(feature = "test-utils")]

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
    time::Duration,
};

use haruspex::{
    protocol::{negotiate, Features},
    testing::peer::{build_peer_world, parse_scenario, vary_scenario, Scenario, ScenarioStepper},
    version::{evaluate_peer, Verdict},
};

const SKIPPED: &[(&str, &str)] = &[];

#[tokio::test]
async fn new_device_uses_joined_app() {
    let scenario = parse_scenario(include_str!(
        "../fixtures/scenarios/devices/new-device-uses-joined-app.json"
    ))
    .unwrap();
    let failure = run(&scenario, false).await;
    assert!(failure.is_none(), "{}: {failure:?}", scenario.name,);
    assert_eq!(scenario.judge(failure), None);
}

#[tokio::test]
async fn access_deny_settles() {
    let scenario = parse_scenario(include_str!(
        "../fixtures/scenarios/access/four-friends-ask-host-answers-by-name.json"
    ))
    .unwrap();
    assert_eq!(run(&scenario, true).await, None, "{}", scenario.name);
}

#[tokio::test]
async fn erase_device_with_unreachable_hub() {
    let scenario = parse_scenario(include_str!(
        "../fixtures/scenarios/devices/erase-device-unreachable-hub.json"
    ))
    .unwrap();
    assert_eq!(run(&scenario, false).await, None, "{}", scenario.name);
}

#[tokio::test]
async fn group_membership_does_not_grant_app_access() {
    let scenario = parse_scenario(include_str!(
        "../fixtures/scenarios/devices/group-membership-grants-no-app-access.json"
    ))
    .unwrap();
    assert_eq!(run(&scenario, false).await, None, "{}", scenario.name);
}

#[tokio::test]
async fn linked_device_unfriend_scenario() {
    for source in [
        include_str!("../fixtures/scenarios/devices/unfriend-reaches-linked-devices.json"),
        include_str!(
            "../fixtures/scenarios/devices/deleted-unfriend-stays-cleared-on-late-sibling.json"
        ),
    ] {
        let scenario = parse_scenario(source).unwrap();
        assert_eq!(run(&scenario, false).await, None, "{}", scenario.name);
    }
}

#[tokio::test]
async fn shared_peer_scenarios() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/scenarios");
    let mut paths: Vec<_> = [
        "",
        "access",
        "app-data",
        "apps",
        "avatar",
        "chat",
        "connections",
        "devices",
        "groups",
        "limits",
        "mutuals",
        "outbox",
        "peer-finish",
        "profile",
        "relay",
        "settings",
        "sync",
        "version",
    ]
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
    let mut skipped: BTreeMap<_, _> = SKIPPED.iter().copied().collect();
    assert_eq!(skipped.len(), SKIPPED.len(), "duplicate skipped scenario");
    println!("scenario | status | first failure or skip reason");
    let mut discrepancies = Vec::new();
    let mut names = BTreeSet::new();
    for path in paths {
        let stem = path.file_stem().unwrap().to_str().unwrap();
        assert!(names.insert(stem.to_owned()), "duplicate scenario: {stem}");
        let text = fs::read_to_string(&path).unwrap();
        let scenario =
            parse_scenario(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        let name = scenario.name.as_str();
        assert_eq!(stem, name);
        if let Some(reason) = skipped.remove(stem) {
            println!("{stem} | skipped | {reason}");
            continue;
        }
        // `HARUSPEX_SCENARIO=<part of a name>` runs only the matching scenarios.
        if std::env::var("HARUSPEX_SCENARIO").is_ok_and(|only| !stem.contains(only.as_str())) {
            continue;
        }
        let access = path
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            == Some("access");
        let mut runs = vec![(name.to_owned(), scenario.clone())];
        for variation in scenario.variations_to_run() {
            let label = format!("{name} [{}]", variation.name);
            if let Some(reason) = variation.unsupported {
                println!("{label} | skipped | {reason}");
                continue;
            }
            match vary_scenario(&text, variation.name) {
                Ok(Ok(varied)) => runs.push((label, varied)),
                Ok(Err(reason)) => println!("{label} | skipped | {reason}"),
                Err(error) => {
                    println!("{label} | not passing | {error}");
                    discrepancies.push(format!("{label}: {error}"));
                }
            }
        }
        for (label, scenario) in runs {
            let failure = run(&scenario, access).await;
            let failure = scenario.judge(failure);
            println!(
                "{label} | {} | {}",
                if failure.is_some() {
                    "not passing"
                } else {
                    "passing"
                },
                failure
                    .as_deref()
                    .or(scenario.known_bug.as_deref())
                    .unwrap_or("-")
            );
            if let Some(failure) = failure {
                discrepancies.push(format!("{label}: {failure}"));
            }
        }
    }
    assert!(skipped.is_empty(), "missing skipped fixtures: {skipped:?}");
    assert!(discrepancies.is_empty(), "{}", discrepancies.join("\n"));
}

async fn run(scenario: &Scenario, access: bool) -> Option<String> {
    let name = scenario.name.as_str();
    tokio::time::timeout(Duration::from_secs(30), async {
        let world = match build_peer_world(scenario).await {
            Ok(world) => world,
            Err(error) => return Some(format!("setup: {error}")),
        };
        let mut stepper = ScenarioStepper::new(scenario, &world);
        loop {
            // these fixtures assume a ready host and observe commands across peers without a
            // separate settle step; the Rust host starts its transport work in background tasks.
            if access {
                if let Err(error) = world.settle().await {
                    break Some(format!("settle: {error}"));
                }
            }
            match stepper.next().await {
                Ok(Some(step)) if !step.ok => {
                    break Some(format!("step {}: {}", step.index, step.message.unwrap()));
                }
                Ok(Some(_)) => {}
                Ok(None) => break check_declared_releases(scenario).err(),
                Err(error) => break Some(error.to_string()),
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("scenario {name} timed out after 30 seconds"))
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
