//! v1 knock outcome conversion at the requester-facing boundary.
//!
//! callers must authenticate the peer and authorize access before sending
//! or applying a status; this conversion does not make those decisions.

use super::super::messages::CoreMessage;
use crate::knock::KnockStatus;

/// construct the v1 outcome from a requester-visible status.
pub fn encode_requester_knock_outcome_v1(knock_id: &str, status: &str) -> Option<CoreMessage> {
    if knock_id.is_empty() {
        return None;
    }
    let status = match status {
        "pending" => KnockStatus::Pending,
        "accepted" => KnockStatus::Accepted,
        "declined" => KnockStatus::Denied,
        _ => return None,
    };
    Some(CoreMessage::KnockOutcome {
        v: 1,
        knock_id: Some(knock_id.to_owned()),
        status,
        granted_role: None,
        granted_resource_ids: Vec::new(),
        by_node_id: None,
        app: None,
    })
}

/// project a valid v1 outcome without exposing actor or grant details.
pub fn decode_requester_knock_outcome_v1(message: &CoreMessage) -> Option<(&str, &'static str)> {
    let CoreMessage::KnockOutcome {
        v: 1,
        knock_id: Some(knock_id),
        status,
        granted_role,
        granted_resource_ids,
        ..
    } = message
    else {
        return None;
    };
    if knock_id.is_empty()
        || (*status == KnockStatus::Denied
            && (granted_role.is_some() || !granted_resource_ids.is_empty()))
    {
        return None;
    }
    Some((knock_id, status.requester_status()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{encode_message, FriendzMessage};
    use serde_json::{json, Value};

    #[test]
    fn shared_v1_cases_round_trip_through_the_wire_codec() {
        let cases: Vec<Value> = serde_json::from_str(include_str!(
            "../../../fixtures/protocol/requester-knock/v1.json"
        ))
        .unwrap();
        for case in cases {
            let id = case["reply"]["knockId"].as_str().unwrap();
            let status = case["reply"]["status"].as_str().unwrap();
            let core = encode_requester_knock_outcome_v1(id, status).unwrap();
            let bytes = encode_message(&FriendzMessage::Core(core)).unwrap();
            let value: Value = serde_json::from_slice(&bytes[4..]).unwrap();
            assert_eq!(value, case["wire"]);
            let message: FriendzMessage = serde_json::from_value(value).unwrap();
            let FriendzMessage::Core(message) = message else {
                panic!("expected core message");
            };
            assert_eq!(
                decode_requester_knock_outcome_v1(&message),
                Some((id, status))
            );
        }
    }

    #[test]
    fn rejects_invalid_outcomes_and_never_exposes_actor() {
        assert!(encode_requester_knock_outcome_v1("", "declined").is_none());
        assert!(encode_requester_knock_outcome_v1("k", "denied").is_none());
        for wire in [
            json!({"type":"knock-outcome","v":2,"knockId":"k","status":"denied"}),
            json!({"type":"knock-outcome","v":0,"knockId":"k","status":"denied"}),
            json!({"type":"knock-outcome","v":1,"status":"denied"}),
            json!({"type":"knock-outcome","v":1,"knockId":"","status":"denied"}),
            json!({"type":"knock-outcome","v":1,"knockId":"k","status":"denied","grantedRole":"member"}),
            json!({"type":"knock-outcome","v":1,"knockId":"k","status":"denied","grantedResourceIds":["private"]}),
        ] {
            let message: CoreMessage = serde_json::from_value(wire).unwrap();
            assert_eq!(decode_requester_knock_outcome_v1(&message), None);
        }
        let ack: CoreMessage = serde_json::from_value(json!({
            "type":"knock-ack","v":1,"knockId":"k","ackerNodeId":"peer"
        }))
        .unwrap();
        assert_eq!(decode_requester_knock_outcome_v1(&ack), None);
        let message: CoreMessage = serde_json::from_value(json!({
            "type":"knock-outcome","v":1,"knockId":"k","status":"denied","byNodeId":"private"
        }))
        .unwrap();
        assert_eq!(
            decode_requester_knock_outcome_v1(&message),
            Some(("k", "declined"))
        );
    }
}
