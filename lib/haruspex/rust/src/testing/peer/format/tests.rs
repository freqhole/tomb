use std::{collections::BTreeSet, fs, path::Path};

use super::*;

#[test]
fn all_shared_scenarios_have_known_steps_and_setup_fields() {
    let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/scenarios");
    let mut files: Vec<_> = ["", "avatar", "devices", "profile", "sync", "version"]
        .into_iter()
        .flat_map(|folder| {
            let paths: Vec<_> = fs::read_dir(directory.join(folder))
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .filter(|path| path.is_file() && path.extension().is_some_and(|ext| ext == "json"))
                .collect();
            assert!(!paths.is_empty(), "no scenarios in {folder:?}");
            paths
        })
        .collect();
    files.sort();
    let mut all_kinds = BTreeSet::new();
    let mut all_setup = BTreeSet::new();
    for path in files {
        let text = fs::read_to_string(&path).unwrap();
        let scenario =
            parse_scenario(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        let kinds: BTreeSet<_> = scenario
            .steps
            .iter()
            .map(|step| match step {
                ScenarioStep::Do { .. } => "do",
                ScenarioStep::Expect { .. } => "expect",
                ScenarioStep::Settle { .. } => "settle",
                ScenarioStep::Advance { .. } => "advance",
                ScenarioStep::Offline { .. } => "offline",
                ScenarioStep::Online { .. } => "online",
                ScenarioStep::Restart { .. } => "restart",
            })
            .collect();
        let raw = expand_scenario(&text).unwrap();
        assert_eq!(raw["steps"].as_array().unwrap().len(), scenario.steps.len());
        let mut setup = BTreeSet::new();
        if let Some(peers) = raw["peers"].as_object() {
            for peer in peers.values() {
                setup.extend(peer.as_object().unwrap().keys().map(String::as_str));
            }
        }
        if scenario.policy.is_some() {
            setup.insert("policy");
        }
        all_kinds.extend(kinds);
        all_setup.extend(setup.into_iter().map(str::to_owned));
    }
    assert_eq!(
        all_kinds,
        BTreeSet::from(["do", "expect", "settle", "advance", "offline", "online", "restart"])
    );
    for field in [
        "agent",
        "features",
        "previous",
        "newer",
        "sends",
        "reachability",
        "alters",
        "device",
        "identity",
        "knows",
        "linked",
        "sync",
        "acceptsVouchedBy",
        "notice",
        "policy",
    ] {
        assert!(
            all_setup.contains(field),
            "missing fixture coverage for {field}"
        );
    }
}

#[test]
fn address_requires_matching_device_declaration() {
    let json = r#"{"name":"link","cast":["nancy.phone"],"peers":{"nancy.phone":{"identity":"nancy","device":"phone"}},"steps":[{"offline":"nancy.phone"}]}"#;
    let scenario = parse_scenario(json).unwrap();
    assert_eq!(scenario.cast, [CastName::NancyPhone]);
    assert!(
        parse_scenario(&json.replace("\"device\":\"phone\"", "\"device\":\"laptop\"")).is_err()
    );
    assert!(
        parse_scenario(&json.replace("\"offline\":\"nancy.phone\"", "\"offline\":\"nancy\""))
            .is_err()
    );
}

#[test]
fn parser_rejects_unknown_keys_and_wrong_json_shapes() {
    for extra in [
        r#""unknown":true,"steps":[]"#,
        r#""peers":null,"steps":[]"#,
        r#""peers":{"nancy":[]},"steps":[]"#,
        r#""peers":{"unknown":{}},"steps":[]"#,
        r#""peers":{"nancy":{"unknown":true}},"steps":[]"#,
        r#""peers":{"nancy":{"agent":{"name":"skein","version":"1.0"}}},"steps":[]"#,
        r#""peers":{"nancy":{"features":{"relay":0}}},"steps":[]"#,
        r#""policy":{"onUnknown":"allow"},"steps":[]"#,
        r#""steps":[{"settle":false}]"#,
        r#""steps":[{"settle":true,"online":"nancy"}]"#,
        r#""steps":[{"offline":"unknown"}]"#,
        r#""steps":[{"peer":"nancy","do":"test","args":null}]"#,
        r#""steps":[{"peer":"nancy","expect":[]}]"#,
        r#""steps":[{"advance":"01s"}]"#,
        r#""steps":[["nancy"]]"#,
    ] {
        assert!(
            parse_scenario(&format!(r#"{{"name":"strict","cast":["nancy"],{extra}}}"#)).is_err(),
            "{extra}"
        );
    }
    assert!(parse_scenario(r#"["strict",[],null,null,[]]"#).is_err());
    let scenario = parse_scenario(r#"{"name":"strict","cast":["nancy"],"peers":{"nancy":{"features":{"relay":1.0}}},"steps":[]}"#).unwrap();
    let peers = scenario.peers.unwrap();
    assert_eq!(
        peers[&CastName::Nancy].features.as_ref().unwrap()["relay"],
        1
    );
}

#[test]
fn use_lists_blocks_before_the_scenario_steps() {
    let scenario = parse_scenario(
        r#"{"name":"composed","cast":["sluggo"],"use":["nancy-has-a-phone","nancy-and-sluggo-are-friends"],"steps":[{"offline":"nancy.phone"}]}"#,
    )
    .unwrap();
    assert_eq!(
        scenario.cast,
        [CastName::Sluggo, CastName::Nancy, CastName::NancyPhone]
    );
    assert_eq!(scenario.steps.len(), 6);
    assert!(matches!(
        scenario.steps.last(),
        Some(ScenarioStep::Offline { .. })
    ));
    assert!(scenario.peers.unwrap().contains_key(&CastName::NancyPhone));
}

#[test]
fn use_rejects_repeats_unknown_blocks_and_conflicting_setup() {
    for (uses, peers, error) in [
        (
            r#"["nancy-has-a-phone","nancy-has-a-phone"]"#,
            "{}",
            "listed twice",
        ),
        (
            r#"["nobody-is-here"]"#,
            "{}",
            "unknown block nobody-is-here",
        ),
        (
            r#"["nancy-has-a-phone"]"#,
            r#"{"nancy.phone":{"identity":"nancy","device":"laptop"}}"#,
            "block nancy-has-a-phone conflicts with an earlier setting at peers.nancy.phone.device",
        ),
    ] {
        let message = parse_scenario(&format!(
            r#"{{"name":"composed","use":{uses},"peers":{peers},"steps":[]}}"#
        ))
        .unwrap_err()
        .to_string();
        assert!(message.contains(error), "{message}");
    }
    assert!(parse_scenario(
        r#"{"name":"composed","use":["nancy-has-a-phone"],"peers":{"nancy.phone":{"device":"phone"}},"steps":[]}"#
    )
    .is_ok());
}

#[test]
fn variations_rewrite_the_expanded_scenario() {
    let json = r#"{"name":"varied","variations":["one-silent-peer"],"use":["nancy-and-sluggo-are-friends"],"steps":[]}"#;
    assert_eq!(
        parse_scenario(json).unwrap().variations,
        ["one-silent-peer"]
    );
    let older = vary_scenario(json, "one-older-peer").unwrap().unwrap();
    assert_eq!(older.peers.unwrap()[&CastName::Sluggo].previous, Some(true));
    let silent = vary_scenario(json, "one-silent-peer").unwrap().unwrap();
    assert_eq!(silent.cast.last(), Some(&CastName::Fritzi));
    assert!(matches!(
        silent.steps.last(),
        Some(ScenarioStep::Expect {
            peer: CastName::Fritzi,
            ..
        })
    ));
    for unsupported in ["through-relay-hub", "two-hubs"] {
        assert!(VARIATIONS
            .iter()
            .any(|variation| variation.name == unsupported && variation.unsupported.is_some()));
        assert!(vary_scenario(json, unsupported).is_err());
    }
    assert!(vary_scenario(
        r#"{"name":"alone","cast":["nancy"],"steps":[]}"#,
        "one-older-peer"
    )
    .unwrap()
    .is_err());
    assert!(vary_scenario(
        r#"{"name":"tamper","cast":["nancy","sluggo"],"peers":{"sluggo":{"sends":"tampered-deadline"}},"steps":[]}"#,
        "one-older-peer"
    )
    .unwrap()
    .is_err_and(|reason| reason.contains("older wire form")));
    assert!(parse_scenario(&json.replace("one-silent-peer", "one-loud-peer")).is_err());
}
