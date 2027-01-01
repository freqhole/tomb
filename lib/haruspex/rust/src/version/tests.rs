//! the shared version fixture: parsing, ordering, ranges, agents, policies and every verdict.
//! the ts engine reads the same file.

use std::cmp::Ordering;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::protocol::{negotiate, Agreed, Features};

use super::{
    evaluate_peer, parse_agent, parse_policy, Semver, Verdict, VersionRange, MAX_VERSION_BYTES,
};

#[derive(Deserialize)]
struct ParseCase {
    input: String,
    major: u32,
    minor: u32,
    patch: u32,
    prerelease: Vec<String>,
    text: String,
}

#[derive(Deserialize)]
struct RangeCase {
    from: String,
    to: String,
    contains: Vec<Membership>,
}

#[derive(Deserialize)]
struct Membership {
    version: String,
    expected: bool,
}

#[derive(Deserialize)]
struct AgentCase {
    name: String,
    input: Value,
    expected: Option<Value>,
}

#[derive(Deserialize)]
struct VerdictCase {
    name: String,
    policy: String,
    agent: Option<Value>,
    #[serde(default)]
    features: Features,
    expected: Value,
}

#[derive(Deserialize)]
struct InvalidPolicy {
    name: String,
    policy: Value,
}

#[derive(Deserialize)]
struct Fixture {
    parse_cases: Vec<ParseCase>,
    reject_cases: Vec<String>,
    order_chain: Vec<String>,
    equal_pairs: Vec<(String, String)>,
    range_cases: Vec<RangeCase>,
    agent_cases: Vec<AgentCase>,
    policies: std::collections::BTreeMap<String, Value>,
    verdict_cases: Vec<VerdictCase>,
    invalid_policies: Vec<InvalidPolicy>,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("../../fixtures/version/policy.json")).unwrap()
}

fn version(text: &str) -> Semver {
    Semver::parse(text).unwrap()
}

#[test]
fn parse_cases_match_the_shared_fixture() {
    for case in fixture().parse_cases {
        let parsed = Semver::parse(&case.input).unwrap_or_else(|_| panic!("{}", case.input));
        assert_eq!(
            (parsed.major(), parsed.minor(), parsed.patch()),
            (case.major, case.minor, case.patch),
            "{}",
            case.input
        );
        assert_eq!(parsed.prerelease(), case.prerelease, "{}", case.input);
        assert_eq!(parsed.to_string(), case.text, "{}", case.input);
    }
}

#[test]
fn reject_cases_match_the_shared_fixture() {
    for input in fixture().reject_cases {
        assert!(Semver::parse(&input).is_err(), "{input:?}");
    }
    assert_eq!(MAX_VERSION_BYTES, 64);
}

#[test]
fn the_order_chain_is_strictly_ascending() {
    let chain = fixture().order_chain;
    for (index, left) in chain.iter().enumerate() {
        for (offset, right) in chain.iter().enumerate() {
            assert_eq!(
                version(left).cmp(&version(right)),
                index.cmp(&offset),
                "{left} against {right}"
            );
        }
    }
}

#[test]
fn equal_pairs_compare_equal() {
    for (left, right) in fixture().equal_pairs {
        assert_eq!(version(&left).cmp(&version(&right)), Ordering::Equal);
        assert_eq!(version(&left), version(&right));
    }
}

#[test]
fn range_cases_match_the_shared_fixture() {
    for case in fixture().range_cases {
        let range = VersionRange::new(version(&case.from), version(&case.to)).unwrap();
        for member in case.contains {
            assert_eq!(
                range.contains(&version(&member.version)),
                member.expected,
                "{} in [{}, {})",
                member.version,
                case.from,
                case.to
            );
        }
    }
}

#[test]
fn agent_cases_match_the_shared_fixture() {
    for case in fixture().agent_cases {
        let actual = parse_agent(&case.input).map(|agent| serde_json::to_value(agent).unwrap());
        assert_eq!(actual, case.expected, "{}", case.name);
    }
}

fn agreed(features: &Features) -> Agreed {
    negotiate(Some(features), Some(features))
}

#[test]
fn verdict_cases_match_the_shared_fixture() {
    let fixture = fixture();
    for case in &fixture.verdict_cases {
        let policy = parse_policy(&fixture.policies[&case.policy]).unwrap();
        let agent = case
            .agent
            .as_ref()
            .map(|value| parse_agent(value).unwrap_or_else(|| panic!("{}", case.name)));
        let verdict = evaluate_peer(agent.as_ref(), &agreed(&case.features), &policy);
        assert_eq!(
            serde_json::to_value(&verdict).unwrap(),
            case.expected,
            "{}",
            case.name
        );
    }
}

#[test]
fn invalid_policies_are_refused() {
    for case in fixture().invalid_policies {
        assert!(parse_policy(&case.policy).is_err(), "{}", case.name);
    }
}

#[test]
fn every_fixture_policy_is_valid() {
    for (name, policy) in fixture().policies {
        assert!(parse_policy(&policy).is_ok(), "{name}");
    }
}

#[test]
fn a_verdict_serializes_without_absent_parts() {
    let verdict = Verdict::UpdateRequired {
        min: version("1.0.0"),
        reason: None,
    };
    assert_eq!(
        serde_json::to_value(verdict).unwrap(),
        json!({ "kind": "update-required", "min": "1.0.0" })
    );
}
