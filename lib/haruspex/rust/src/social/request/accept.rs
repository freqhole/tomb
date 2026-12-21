//! pure accept-rule evaluation over facts supplied by a trusted provider.

use serde::{Deserialize, Serialize};

use crate::acl::Role;
use crate::friend::FriendStatus;

pub const MAX_ACCEPT_RULES: usize = 32;

/// a condition that can be used by the single reusable social accept-rules list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum AcceptCondition {
    IsFriend {},
    HasOutboundRequest {},
    FriendStatusIs { status: FriendStatus },
    VouchedBy { source: String },
    KnownIdentity {},
    HasAccessElsewhere { service: String, min_role: Role },
    RelayedBy { kind: RelayKind },
    ValidInviteCode {},
}

/// the result requested by the first matching accept rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcceptAction {
    Accept,
    Pending,
    Reject,
    Ignore,
}

/// whether a message was relayed through a hub or friend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayKind {
    Hub,
    Friend,
}

/// one ordered `when`/`then` rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcceptRule {
    #[serde(rename = "when")]
    pub r#when: AcceptCondition,
    #[serde(rename = "then")]
    pub r#then: AcceptAction,
}

/// an access grant from another service.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcceptAccess {
    pub service: String,
    pub role: Role,
}

/// facts collected by a trusted provider for a single evaluation.
///
/// callers must supply these facts from trusted sources; claims in an incoming
/// payload are not evidence and must not be copied into this structure.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AcceptFacts {
    pub is_friend: bool,
    pub has_outbound_request: bool,
    pub friend_status: Option<FriendStatus>,
    pub known_identity: bool,
    pub vouched_sources: Vec<String>,
    pub access: Vec<AcceptAccess>,
    pub relayed_by: Option<RelayKind>,
    pub valid_invite_code: bool,
}

/// the fail-closed result of evaluating the ordered rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcceptDecision {
    Blocked,
    Action {
        action: AcceptAction,
        matched_rule_index: Option<usize>,
    },
}

/// invalid rule-list input; unknown enum values are rejected during deserialization.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AcceptError {
    #[error("accept facts contain an empty {field}")]
    EmptyFact { field: &'static str },
    #[error("accept rules exceed the maximum of {MAX_ACCEPT_RULES} (got {actual})")]
    TooManyRules { actual: usize },
    #[error("accept rule {rule_index} has an empty vouched source")]
    EmptyVouchedSource { rule_index: usize },
    #[error("accept rule {rule_index} has an empty service")]
    EmptyService { rule_index: usize },
}

/// returns the ordered, reusable baseline rules: friends, then outbound requests.
pub fn default_accept_rules() -> [AcceptRule; 2] {
    [
        AcceptRule {
            r#when: AcceptCondition::IsFriend {},
            r#then: AcceptAction::Accept,
        },
        AcceptRule {
            r#when: AcceptCondition::HasOutboundRequest {},
            r#then: AcceptAction::Accept,
        },
    ]
}

/// evaluates the first matching rule without mutating rules or facts.
///
/// blocked friend status takes precedence over all otherwise matching rules.
pub fn evaluate_accept_rules(
    rules: &[AcceptRule],
    facts: &AcceptFacts,
) -> Result<AcceptDecision, AcceptError> {
    if facts.vouched_sources.iter().any(String::is_empty) {
        return Err(AcceptError::EmptyFact {
            field: "vouched source",
        });
    }
    if facts.access.iter().any(|grant| grant.service.is_empty()) {
        return Err(AcceptError::EmptyFact { field: "service" });
    }
    validate_rules(rules)?;

    if facts.friend_status == Some(FriendStatus::Blocked) {
        return Ok(AcceptDecision::Blocked);
    }

    for (matched_rule_index, rule) in rules.iter().enumerate() {
        if condition_matches(&rule.r#when, facts) {
            return Ok(AcceptDecision::Action {
                action: rule.r#then,
                matched_rule_index: Some(matched_rule_index),
            });
        }
    }

    Ok(AcceptDecision::Action {
        action: AcceptAction::Pending,
        matched_rule_index: None,
    })
}

fn validate_rules(rules: &[AcceptRule]) -> Result<(), AcceptError> {
    if rules.len() > MAX_ACCEPT_RULES {
        return Err(AcceptError::TooManyRules {
            actual: rules.len(),
        });
    }

    for (rule_index, rule) in rules.iter().enumerate() {
        match &rule.r#when {
            AcceptCondition::VouchedBy { source } if source.is_empty() => {
                return Err(AcceptError::EmptyVouchedSource { rule_index });
            }
            AcceptCondition::HasAccessElsewhere { service, .. } if service.is_empty() => {
                return Err(AcceptError::EmptyService { rule_index });
            }
            _ => {}
        }
    }

    Ok(())
}

fn condition_matches(condition: &AcceptCondition, facts: &AcceptFacts) -> bool {
    match condition {
        AcceptCondition::IsFriend {} => facts.is_friend,
        AcceptCondition::HasOutboundRequest {} => facts.has_outbound_request,
        AcceptCondition::FriendStatusIs { status } => facts.friend_status == Some(*status),
        AcceptCondition::VouchedBy { source } => {
            facts.vouched_sources.iter().any(|known| known == source)
        }
        AcceptCondition::KnownIdentity {} => facts.known_identity,
        AcceptCondition::HasAccessElsewhere { service, min_role } => facts
            .access
            .iter()
            .any(|grant| grant.service == *service && grant.role >= *min_role),
        AcceptCondition::RelayedBy { kind } => facts.relayed_by == Some(*kind),
        AcceptCondition::ValidInviteCode {} => facts.valid_invite_code,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        default_accept_rules, evaluate_accept_rules, AcceptAccess, AcceptAction, AcceptCondition,
        AcceptDecision, AcceptError, AcceptFacts, AcceptRule, RelayKind, MAX_ACCEPT_RULES,
    };
    use crate::acl::Role;
    use crate::friend::FriendStatus;

    fn rule(condition: AcceptCondition, action: AcceptAction) -> AcceptRule {
        AcceptRule {
            r#when: condition,
            r#then: action,
        }
    }

    fn action(action: AcceptAction, matched_rule_index: Option<usize>) -> AcceptDecision {
        AcceptDecision::Action {
            action,
            matched_rule_index,
        }
    }

    #[test]
    fn evaluates_first_match_and_preserves_original_rule_index() {
        let rules = [
            rule(AcceptCondition::KnownIdentity {}, AcceptAction::Reject),
            rule(AcceptCondition::IsFriend {}, AcceptAction::Accept),
        ];
        let facts = AcceptFacts {
            known_identity: true,
            is_friend: true,
            ..AcceptFacts::default()
        };

        assert_eq!(
            evaluate_accept_rules(&rules, &facts),
            Ok(action(AcceptAction::Reject, Some(0)))
        );
    }

    #[test]
    fn blocked_status_overrides_positive_facts_and_accept_rules() {
        let facts = AcceptFacts {
            is_friend: true,
            has_outbound_request: true,
            known_identity: true,
            valid_invite_code: true,
            friend_status: Some(FriendStatus::Blocked),
            ..AcceptFacts::default()
        };
        let rules = default_accept_rules();

        assert_eq!(
            evaluate_accept_rules(&rules, &facts),
            Ok(AcceptDecision::Blocked)
        );
    }

    #[test]
    fn unmatched_facts_return_pending_without_a_rule_index() {
        assert_eq!(
            evaluate_accept_rules(&[], &AcceptFacts::default()),
            Ok(action(AcceptAction::Pending, None))
        );
    }

    #[test]
    fn default_rules_accept_friends_before_outbound_requests() {
        let rules = default_accept_rules();
        assert_eq!(rules.len(), 2);
        assert_eq!(
            evaluate_accept_rules(
                &rules,
                &AcceptFacts {
                    is_friend: true,
                    has_outbound_request: true,
                    ..AcceptFacts::default()
                }
            ),
            Ok(action(AcceptAction::Accept, Some(0)))
        );
        assert_eq!(
            evaluate_accept_rules(
                &rules,
                &AcceptFacts {
                    has_outbound_request: true,
                    ..AcceptFacts::default()
                }
            ),
            Ok(action(AcceptAction::Accept, Some(1)))
        );
    }

    #[test]
    fn every_condition_uses_its_corresponding_trusted_fact() {
        let cases = [
            (
                AcceptCondition::IsFriend {},
                AcceptFacts {
                    is_friend: true,
                    ..AcceptFacts::default()
                },
            ),
            (
                AcceptCondition::HasOutboundRequest {},
                AcceptFacts {
                    has_outbound_request: true,
                    ..AcceptFacts::default()
                },
            ),
            (
                AcceptCondition::FriendStatusIs {
                    status: FriendStatus::Accepted,
                },
                AcceptFacts {
                    friend_status: Some(FriendStatus::Accepted),
                    ..AcceptFacts::default()
                },
            ),
            (
                AcceptCondition::VouchedBy {
                    source: "trusted-peer".into(),
                },
                AcceptFacts {
                    vouched_sources: vec!["trusted-peer".into()],
                    ..AcceptFacts::default()
                },
            ),
            (
                AcceptCondition::KnownIdentity {},
                AcceptFacts {
                    known_identity: true,
                    ..AcceptFacts::default()
                },
            ),
            (
                AcceptCondition::HasAccessElsewhere {
                    service: "music".into(),
                    min_role: Role::Member,
                },
                AcceptFacts {
                    access: vec![AcceptAccess {
                        service: "music".into(),
                        role: Role::Admin,
                    }],
                    ..AcceptFacts::default()
                },
            ),
            (
                AcceptCondition::RelayedBy {
                    kind: RelayKind::Hub,
                },
                AcceptFacts {
                    relayed_by: Some(RelayKind::Hub),
                    ..AcceptFacts::default()
                },
            ),
            (
                AcceptCondition::ValidInviteCode {},
                AcceptFacts {
                    valid_invite_code: true,
                    ..AcceptFacts::default()
                },
            ),
        ];

        for (condition, facts) in cases {
            assert_eq!(
                evaluate_accept_rules(&[rule(condition, AcceptAction::Ignore)], &facts),
                Ok(action(AcceptAction::Ignore, Some(0)))
            );
        }

        for status in [
            FriendStatus::Pending,
            FriendStatus::Accepted,
            FriendStatus::Allowed,
        ] {
            assert_eq!(
                evaluate_accept_rules(
                    &[rule(
                        AcceptCondition::FriendStatusIs { status },
                        AcceptAction::Accept
                    )],
                    &AcceptFacts {
                        friend_status: Some(status),
                        ..AcceptFacts::default()
                    }
                ),
                Ok(action(AcceptAction::Accept, Some(0)))
            );
        }
    }

    #[test]
    fn access_requires_exact_service_and_at_least_the_requested_role() {
        for role in Role::ALL {
            let expected = if role >= Role::Admin {
                action(AcceptAction::Accept, Some(0))
            } else {
                action(AcceptAction::Pending, None)
            };
            let result = evaluate_accept_rules(
                &[rule(
                    AcceptCondition::HasAccessElsewhere {
                        service: "music".into(),
                        min_role: Role::Admin,
                    },
                    AcceptAction::Accept,
                )],
                &AcceptFacts {
                    access: vec![
                        AcceptAccess {
                            service: "other".into(),
                            role: Role::Root,
                        },
                        AcceptAccess {
                            service: "music".into(),
                            role,
                        },
                    ],
                    ..AcceptFacts::default()
                },
            );
            assert_eq!(result, Ok(expected));
        }
    }

    #[test]
    fn rejects_empty_parameters_and_oversized_rule_lists() {
        assert_eq!(
            evaluate_accept_rules(
                &[rule(
                    AcceptCondition::VouchedBy {
                        source: String::new(),
                    },
                    AcceptAction::Accept
                )],
                &AcceptFacts::default()
            ),
            Err(AcceptError::EmptyVouchedSource { rule_index: 0 })
        );
        assert_eq!(
            evaluate_accept_rules(
                &[rule(
                    AcceptCondition::HasAccessElsewhere {
                        service: String::new(),
                        min_role: Role::Viewer,
                    },
                    AcceptAction::Accept
                )],
                &AcceptFacts::default()
            ),
            Err(AcceptError::EmptyService { rule_index: 0 })
        );

        let too_many =
            vec![rule(AcceptCondition::IsFriend {}, AcceptAction::Accept); MAX_ACCEPT_RULES + 1];
        assert_eq!(
            evaluate_accept_rules(&too_many, &AcceptFacts::default()),
            Err(AcceptError::TooManyRules {
                actual: MAX_ACCEPT_RULES + 1
            })
        );
    }

    #[test]
    fn when_then_contract_rejects_unknown_conditions_and_actions() {
        let valid =
            serde_json::from_str::<AcceptRule>(r#"{"when":{"type":"is_friend"},"then":"accept"}"#)
                .unwrap();
        assert_eq!(
            valid,
            rule(AcceptCondition::IsFriend {}, AcceptAction::Accept)
        );
        assert_eq!(
            serde_json::to_value(&valid).unwrap(),
            serde_json::json!({"when":{"type":"is_friend"},"then":"accept"})
        );

        assert!(serde_json::from_str::<AcceptRule>(
            r#"{"when":{"type":"payload_claim"},"then":"accept"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<AcceptRule>(
            r#"{"when":{"type":"is_friend"},"then":"authorize"}"#
        )
        .is_err());
        let invalid_parameter = serde_json::from_str::<AcceptRule>(
            r#"{"when":{"type":"has_access_elsewhere","service":"","min_role":"root"},"then":"accept"}"#,
        )
        .unwrap();
        assert_eq!(
            evaluate_accept_rules(&[invalid_parameter], &AcceptFacts::default()),
            Err(AcceptError::EmptyService { rule_index: 0 })
        );
    }

    #[test]
    fn evaluation_does_not_mutate_rules_or_facts() {
        let rules = default_accept_rules();
        let facts = AcceptFacts {
            is_friend: true,
            vouched_sources: vec!["provider".into()],
            access: vec![AcceptAccess {
                service: "music".into(),
                role: Role::Member,
            }],
            ..AcceptFacts::default()
        };
        let original_rules = rules.clone();
        let original_facts = facts.clone();

        let _ = evaluate_accept_rules(&rules, &facts).unwrap();

        assert_eq!(rules, original_rules);
        assert_eq!(facts, original_facts);
    }
}
