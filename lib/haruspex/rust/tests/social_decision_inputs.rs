use haruspex::social as decision;
use haruspex::{identity, social};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;

#[derive(Deserialize)]
struct Case {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    valid: bool,
    value: Value,
}

fn check<T: DeserializeOwned + Serialize>(case: &Case) {
    let parsed = serde_json::from_value::<T>(case.value.clone());
    assert_eq!(parsed.is_ok(), case.valid, "{}", case.name);
    if let Ok(value) = parsed {
        assert_eq!(
            serde_json::to_value(value).unwrap(),
            case.value,
            "{}",
            case.name
        );
    }
}

#[test]
fn shared_decision_input_fixtures() {
    let cases: Vec<Case> = serde_json::from_str(include_str!(
        "../fixtures/record/social-decision-inputs.json"
    ))
    .unwrap();
    for case in &cases {
        match case.kind.as_str() {
            "ids" => check::<decision::DecisionIds>(case),
            "claim" => check::<decision::DecisionClaim>(case),
            "rate" => check::<decision::RateWindow>(case),
            "incoming" => check::<decision::IncomingFriendRequest>(case),
            "outcome" => check::<decision::FriendRequestOutcomeEvent>(case),
            "kind" => check::<decision::SocialRecordKind>(case),
            kind => panic!("unknown fixture kind {kind}"),
        }
    }
}

#[test]
fn constructed_values_are_validated_without_serde() {
    use decision::{
        DecisionIds, FriendRequestOutcomeEvent, IncomingFriendRequest, Introduction, RateWindow,
        RequestSource,
    };
    use identity::{foundation::KeyScheme, PeerKey};
    use social::RequestId;
    use std::collections::BTreeMap;

    let invalid_peer = PeerKey {
        scheme: KeyScheme::Ed25519V1,
        public_key: vec![],
    };
    let invalid_ids = DecisionIds {
        event_key: String::new(),
        values: BTreeMap::new(),
    };
    assert!(invalid_ids.validate().is_err());
    assert!(serde_json::to_value(invalid_ids).is_err());
    assert!(RateWindow {
        peer: invalid_peer.clone(),
        attempts: vec![]
    }
    .validate()
    .is_err());
    let introduction = Introduction {
        name: String::new(),
        bio: None,
        avatar: None,
        accent: Some(i64::MAX),
        message: None,
        via: None,
        vouched_by: None,
    };
    assert!(introduction.validate().is_err());
    assert!(serde_json::to_value(&introduction).is_err());
    assert!(FriendRequestOutcomeEvent {
        request_id: RequestId::new("r").unwrap(),
        from: invalid_peer.clone(),
        resolved_by: invalid_peer.clone(),
        outcome: social::FriendOutcome::Accepted,
        resolved_at: social::UnixMillis::new(0).unwrap(),
        request_deadline: None,
        profile: None,
    }
    .validate()
    .is_err());
    assert!(IncomingFriendRequest {
        request_id: RequestId::new("r").unwrap(),
        from: invalid_peer,
        introduction,
        sent_at: None,
        expires_at: None,
        relayed_by: None,
        source: RequestSource::Direct,
    }
    .validate()
    .is_err());
}
