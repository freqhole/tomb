#![cfg(all(feature = "test-utils", feature = "backup"))]

use std::{fs, path::Path};

use haruspex::testing::peer::{build_peer_world, parse_scenario, ScenarioStepper};

#[tokio::test]
async fn shared_backup_scenarios() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/scenarios/backup");
    let mut paths: Vec<_> = fs::read_dir(fixtures)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    paths.sort();
    assert_eq!(paths.len(), 3);
    let mut failures = Vec::new();
    for path in paths {
        let scenario = parse_scenario(&fs::read_to_string(&path).unwrap())
            .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        let name = scenario.name.clone();
        assert_eq!(path.file_stem().unwrap().to_str(), Some(name.as_str()));
        let world = build_peer_world(&scenario)
            .await
            .unwrap_or_else(|error| panic!("{name}: setup: {error}"));
        let mut stepper = ScenarioStepper::new(&scenario, &world);
        let failure = loop {
            match stepper.next().await {
                Ok(Some(step)) if !step.ok => {
                    break Some(format!("step {}: {}", step.index, step.message.unwrap()));
                }
                Ok(Some(_)) => {}
                Ok(None) => break None,
                Err(error) => break Some(error.to_string()),
            }
        };
        println!("{name} | {}", failure.as_deref().unwrap_or("passing"));
        if let Some(failure) = failure {
            failures.push(format!("{name}: {failure}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
