//! the shared resend cases: a request dropped because its sender is blocked leaves no claim, so
//! after an unblock the same request id is taken. the ts engine reads the same file.

use serde::Deserialize;
use serde_json::json;

use crate::social::{
    DeltaOperation, IncomingFriendRequest, SocialRecord, SocialService, UnixMillis,
};

use super::super::super::request::tests::{caller, claim_ids, key, policy, service, snapshot};
use super::super::tests::block::{apply, decide};

#[derive(Deserialize)]
struct Fixture {
    local_peer: String,
    remote_peer: String,
    resend_cases: Vec<ResendCase>,
}

#[derive(Deserialize)]
struct ResendCase {
    name: String,
    request_id: String,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
struct Step {
    #[serde(rename = "do")]
    command: String,
    now: i64,
    expected_claim: Option<String>,
    #[serde(default)]
    expected_operations: usize,
}

#[test]
fn resend_cases_match_shared_fixture() {
    let fixture: Fixture = serde_json::from_str(include_str!(
        "../../../../fixtures/social/block-management.json"
    ))
    .unwrap();
    let remote = key(&fixture.remote_peer);
    for case in &fixture.resend_cases {
        let event: IncomingFriendRequest = serde_json::from_value(json!({
            "request_id": case.request_id,
            "from": fixture.remote_peer,
            "introduction": {"name": "peer", "bio": null, "avatar": null, "accent": null,
                "message": null, "via": null, "vouched_by": null},
            "sent_at": null,
            "expires_at": null,
            "relayed_by": null,
            "source": "direct",
        }))
        .unwrap();
        let ids = claim_ids(
            "resend-event",
            "incoming_friend_request",
            &remote,
            &case.request_id,
        );
        let mut stored = snapshot(&fixture.local_peer);
        for step in &case.steps {
            if step.command != "incoming" {
                let decision = decide(&step.command, &stored, &remote, step.now);
                apply(&mut stored, &decision.delta.operations);
                continue;
            }
            let decision = service()
                .incoming_friend_request(
                    &caller(),
                    &stored,
                    &event,
                    &policy(1, None),
                    UnixMillis::new(step.now).unwrap(),
                    &ids,
                )
                .unwrap();
            assert_eq!(
                decision
                    .delta
                    .claim
                    .as_ref()
                    .map(|claim| claim.decision.clone()),
                step.expected_claim,
                "{}",
                case.name
            );
            assert_eq!(
                decision.delta.operations.len(),
                step.expected_operations,
                "{}",
                case.name
            );
            let pending = decision.delta.operations.iter().any(|operation| {
                matches!(
                    operation,
                    DeltaOperation::Upsert {
                        record: SocialRecord::PendingRequest(_)
                    }
                )
            });
            assert_eq!(pending, step.expected_operations > 0, "{}", case.name);
        }
    }
}
