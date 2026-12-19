use haruspex::acl::Role;
use haruspex::friend::FriendStatus;
use haruspex::social::{
    evaluate_accept_rules, AcceptAccess, AcceptAction, AcceptDecision, AcceptFacts, AcceptRule,
    RelayKind,
};
use serde::Deserialize;
use serde_json::Value;

#[derive(Default, Deserialize)]
#[serde(default)]
struct Facts {
    is_friend: bool,
    has_outbound_request: bool,
    friend_status: Option<FriendStatus>,
    known_identity: bool,
    vouched_sources: Vec<String>,
    access: Vec<Access>,
    relayed_by: Option<RelayKind>,
    valid_invite_code: bool,
}

#[derive(Deserialize)]
struct Access {
    service: String,
    role: Role,
}

#[derive(Deserialize)]
struct Expected {
    action: Option<AcceptAction>,
    matched_rule_index: Option<usize>,
    blocked: Option<bool>,
    error: Option<bool>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    rules: Vec<Value>,
    facts: Facts,
    expected: Expected,
}

#[test]
fn shared_accept_rule_cases() {
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("../fixtures/record/social-accept.json")).unwrap();
    for case in cases {
        let rules: Result<Vec<AcceptRule>, _> =
            case.rules.into_iter().map(serde_json::from_value).collect();
        if case.expected.error == Some(true) && rules.is_err() {
            continue;
        }
        let facts = AcceptFacts {
            is_friend: case.facts.is_friend,
            has_outbound_request: case.facts.has_outbound_request,
            friend_status: case.facts.friend_status,
            known_identity: case.facts.known_identity,
            vouched_sources: case.facts.vouched_sources,
            access: case
                .facts
                .access
                .into_iter()
                .map(|entry| AcceptAccess {
                    service: entry.service,
                    role: entry.role,
                })
                .collect(),
            relayed_by: case.facts.relayed_by,
            valid_invite_code: case.facts.valid_invite_code,
        };
        let result = evaluate_accept_rules(&rules.unwrap(), &facts);
        if case.expected.error == Some(true) {
            assert!(result.is_err(), "{}", case.name);
            continue;
        }
        let expected = if case.expected.blocked == Some(true) {
            AcceptDecision::Blocked
        } else {
            AcceptDecision::Action {
                action: case.expected.action.unwrap(),
                matched_rule_index: case.expected.matched_rule_index,
            }
        };
        assert_eq!(result.unwrap(), expected, "{}", case.name);
    }
}
