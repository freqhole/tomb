#![cfg(all(feature = "test-utils", feature = "seal"))]
//! the shared sealed chat scenarios (`fixtures/scenarios/chat/sealed`): every message is sealed by
//! the real seal manager and only ciphertext crosses the loopback network.

use std::{fs, path::Path};

use haruspex::testing::peer::{build_sealed_peer_world, parse_scenario, ScenarioStepper};

#[tokio::test]
async fn sealed_chat_scenarios() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/scenarios/chat/sealed");
    let mut paths: Vec<_> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    paths.sort();
    assert!(!paths.is_empty(), "no sealed chat scenarios");
    let mut failures = Vec::new();
    for path in paths {
        let scenario = parse_scenario(&fs::read_to_string(&path).unwrap())
            .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        let name = scenario.name.clone();
        assert_eq!(path.file_stem().unwrap().to_str().unwrap(), name);
        let world = match build_sealed_peer_world(&scenario).await {
            Ok(world) => world,
            Err(error) => {
                failures.push(format!("{name}: setup: {error}"));
                continue;
            }
        };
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
        failures.extend(failure.map(|failure| format!("{name}: {failure}")));
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
