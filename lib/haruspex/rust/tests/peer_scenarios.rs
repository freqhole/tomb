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

const GROUPS_NOT_IMPLEMENTED: &str = "unimplemented: GROUPS-1r";
const SKIPPED: &[(&str, &str)] = &[
    ("duplicate-invite-idempotent", GROUPS_NOT_IMPLEMENTED),
    ("group-create-invite-accept", GROUPS_NOT_IMPLEMENTED),
    ("group-device-authority", GROUPS_NOT_IMPLEMENTED),
    ("group-notice-not-from-owner", GROUPS_NOT_IMPLEMENTED),
    ("group-reply-not-authorized", GROUPS_NOT_IMPLEMENTED),
    ("invite-declined", GROUPS_NOT_IMPLEMENTED),
    ("invite-flood-bounded", GROUPS_NOT_IMPLEMENTED),
    ("invite-from-blocked-friend-dropped", GROUPS_NOT_IMPLEMENTED),
    ("invite-from-non-friend-dropped", GROUPS_NOT_IMPLEMENTED),
    ("invite-to-non-friend-refused", GROUPS_NOT_IMPLEMENTED),
    (
        "invite-to-offline-friend-unreachable",
        GROUPS_NOT_IMPLEMENTED,
    ),
    ("member-leaves", GROUPS_NOT_IMPLEMENTED),
    ("owner-deletes-group", GROUPS_NOT_IMPLEMENTED),
    ("owner-removes-member", GROUPS_NOT_IMPLEMENTED),
];

#[tokio::test]
async fn shared_peer_scenarios() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/scenarios");
    let mut paths: Vec<_> = [
        "", "avatar", "devices", "groups", "profile", "sync", "version",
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
        if let Some(reason) = skipped.remove(stem) {
            println!("{stem} | skipped | {reason}");
            continue;
        }
        let scenario = parse_scenario(&fs::read_to_string(&path).unwrap())
            .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        let name = scenario.name.as_str();
        assert_eq!(stem, name);
        let world = match build_peer_world(&scenario).await {
            Ok(world) => world,
            Err(error) => {
                println!("{name} | not passing | setup: {error}");
                discrepancies.push(format!("{name}: {error}"));
                continue;
            }
        };
        let mut stepper = ScenarioStepper::new(&scenario, &world);
        let failure = loop {
            match stepper.next().await {
                Ok(Some(step)) if !step.ok => {
                    break Some(format!("step {}: {}", step.index, step.message.unwrap()))
                }
                Ok(Some(_)) => {}
                Ok(None) => break check_declared_releases(&scenario).err(),
                Err(error) => break Some(error.to_string()),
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
        if let Some(failure) = failure {
            discrepancies.push(format!("{name}: {failure}"));
        }
    }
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
