//! admission policy over authenticated sender status, independent of presence.

use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use crate::friend::FriendStatus;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, ZodSchema)]
pub enum Reachability {
    #[serde(rename = "open")]
    Open,
    #[default]
    #[serde(rename = "friends")]
    Friends,
    #[serde(rename = "nobody")]
    Nobody,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum MessageClass {
    Hello,
    FriendRequest,
    FriendOutcome,
    RelayPut,
    RelayItems,
    Heartbeat,
    Profile,
    Other,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Admission {
    Answer,
    ProcessSilently,
    Drop,
}

pub fn decide_reachability(
    reachability: Reachability,
    edge: Option<FriendStatus>,
    message: MessageClass,
    has_outbound_pending: bool,
) -> Admission {
    use Admission::{Answer, Drop, ProcessSilently};
    if edge == Some(FriendStatus::Blocked) {
        return Drop;
    }
    match reachability {
        Reachability::Open => Answer,
        Reachability::Friends => match edge {
            Some(FriendStatus::Accepted | FriendStatus::Allowed) => Answer,
            _ => match message {
                MessageClass::FriendRequest => ProcessSilently,
                MessageClass::FriendOutcome if has_outbound_pending => ProcessSilently,
                _ => Drop,
            },
        },
        Reachability::Nobody => Drop,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_reachability_decisions() {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Case {
            reachability: Reachability,
            edge: String,
            message: MessageClass,
            has_outbound_pending: bool,
            expected: Admission,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../../fixtures/reachability/decisions.json"
        ))
        .unwrap();
        for (index, case) in cases.into_iter().enumerate() {
            let edge = match case.edge.as_str() {
                "none" => None,
                "pending" => Some(FriendStatus::Pending),
                "accepted" => Some(FriendStatus::Accepted),
                "allowed" => Some(FriendStatus::Allowed),
                "blocked" => Some(FriendStatus::Blocked),
                value => panic!("unknown edge status: {value}"),
            };
            assert_eq!(
                decide_reachability(
                    case.reachability,
                    edge,
                    case.message,
                    case.has_outbound_pending
                ),
                case.expected,
                "case {index}"
            );
        }
    }
}
