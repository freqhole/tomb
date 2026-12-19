//! ordered profile-field authorization, using only caller-supplied audience facts.
//! this selects fields, not values or app listings; `apps` still requires per-app opt-in.

use serde::{de, Deserialize, Deserializer, Serialize, Serializer};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ProfileField {
    Name,
    Avatar,
    Bio,
    Accent,
    Apps,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum ProfileAudience {
    Requester,
    Group(String),
    AnyGroup,
    Friend,
    Relay,
    Stranger,
    Everyone,
}

impl Serialize for ProfileAudience {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Requester => serializer.serialize_str("requester"),
            Self::Group(id) if !id.is_empty() && id != "*" => {
                serializer.serialize_str(&format!("group:{id}"))
            }
            Self::Group(_) => Err(serde::ser::Error::custom("invalid group audience")),
            Self::AnyGroup => serializer.serialize_str("group:*"),
            Self::Friend => serializer.serialize_str("friend"),
            Self::Relay => serializer.serialize_str("relay"),
            Self::Stranger => serializer.serialize_str("stranger"),
            Self::Everyone => serializer.serialize_str("everyone"),
        }
    }
}

impl<'de> Deserialize<'de> for ProfileAudience {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        match raw.as_str() {
            "requester" => Ok(Self::Requester),
            "group:*" => Ok(Self::AnyGroup),
            "friend" => Ok(Self::Friend),
            "relay" => Ok(Self::Relay),
            "stranger" => Ok(Self::Stranger),
            "everyone" => Ok(Self::Everyone),
            _ => raw
                .strip_prefix("group:")
                .filter(|id| !id.is_empty())
                .map(|id| Self::Group(id.to_owned()))
                .ok_or_else(|| de::Error::custom("unknown profile audience")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProfileDisclosureRule {
    pub audience: ProfileAudience,
    pub fields: Vec<ProfileField>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProfilePolicy {
    pub disclosure: Vec<ProfileDisclosureRule>,
}

/// complete trusted facts for this disclosure context, never inferred from a payload.
/// `audiences` contains only requester/friend/relay/stranger; groups are exact ids.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProfileAudienceFacts {
    pub audiences: Vec<ProfileAudience>,
    pub groups: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfileDisclosure {
    pub fields: Vec<ProfileField>,
    pub matched_rule_index: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum ProfileDisclosureError {
    #[error("profile policy is missing")]
    MissingPolicy,
    #[error("profile audience facts are missing")]
    MissingFacts,
    #[error("profile field bounds are missing")]
    MissingBounds,
    #[error("profile audience facts are invalid")]
    InvalidFacts,
    #[error("profile disclosure rule is invalid")]
    InvalidRule,
}

/// explicit v1 defaults; omission at evaluation time never invokes these defaults.
pub fn default_profile_policy() -> ProfilePolicy {
    let all = vec![
        ProfileField::Name,
        ProfileField::Avatar,
        ProfileField::Bio,
        ProfileField::Accent,
        ProfileField::Apps,
    ];
    ProfilePolicy {
        disclosure: [
            ProfileAudience::Requester,
            ProfileAudience::AnyGroup,
            ProfileAudience::Friend,
            ProfileAudience::Relay,
            ProfileAudience::Stranger,
        ]
        .into_iter()
        .map(|audience| ProfileDisclosureRule {
            fields: if audience == ProfileAudience::Stranger {
                vec![]
            } else {
                all.clone()
            },
            audience,
        })
        .collect(),
    }
}

/// selects the first matching rule, then intersects its fields with app-owned bounds.
/// an empty intersection does not fall through to a later, more permissive rule.
pub fn evaluate_profile_disclosure(
    policy: Option<&ProfilePolicy>,
    facts: Option<&ProfileAudienceFacts>,
    allowed_profile_fields: Option<&[ProfileField]>,
) -> Result<ProfileDisclosure, ProfileDisclosureError> {
    let policy = policy.ok_or(ProfileDisclosureError::MissingPolicy)?;
    let facts = facts.ok_or(ProfileDisclosureError::MissingFacts)?;
    let allowed = allowed_profile_fields.ok_or(ProfileDisclosureError::MissingBounds)?;
    if facts.audiences.iter().any(|audience| {
        !matches!(
            audience,
            ProfileAudience::Requester
                | ProfileAudience::Friend
                | ProfileAudience::Relay
                | ProfileAudience::Stranger
        )
    }) || facts.groups.iter().any(String::is_empty)
    {
        return Err(ProfileDisclosureError::InvalidFacts);
    }
    if policy.disclosure.iter().any(
        |rule| matches!(&rule.audience, ProfileAudience::Group(id) if id.is_empty() || id == "*"),
    ) {
        return Err(ProfileDisclosureError::InvalidRule);
    }
    for (index, rule) in policy.disclosure.iter().enumerate() {
        let matches = match &rule.audience {
            ProfileAudience::Everyone => true,
            ProfileAudience::AnyGroup => !facts.groups.is_empty(),
            ProfileAudience::Group(id) => facts.groups.contains(id),
            audience => facts.audiences.contains(audience),
        };
        if matches {
            let mut fields = Vec::new();
            for field in &rule.fields {
                if allowed.contains(field) && !fields.contains(field) {
                    fields.push(*field);
                }
            }
            return Ok(ProfileDisclosure {
                fields,
                matched_rule_index: Some(index),
            });
        }
    }
    Ok(ProfileDisclosure {
        fields: vec![],
        matched_rule_index: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[derive(Deserialize)]
    struct Case {
        name: String,
        policy: Value,
        facts: Value,
        allowed: Value,
        expected: Value,
    }

    #[test]
    fn shared_profile_disclosure_cases() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../fixtures/record/social-profile.json"))
                .unwrap();
        for case in cases {
            let policy = serde_json::from_value::<Option<ProfilePolicy>>(case.policy);
            let facts = serde_json::from_value::<Option<ProfileAudienceFacts>>(case.facts);
            let allowed = serde_json::from_value::<Option<Vec<ProfileField>>>(case.allowed);
            let actual = match (policy, facts, allowed) {
                (Ok(policy), Ok(facts), Ok(allowed)) => {
                    evaluate_profile_disclosure(policy.as_ref(), facts.as_ref(), allowed.as_deref())
                        .map(|result| {
                            serde_json::json!({
                                "fields": result.fields,
                                "matched_rule_index": result.matched_rule_index,
                            })
                        })
                        .unwrap_or_else(|_| serde_json::json!({"error": true}))
                }
                _ => serde_json::json!({"error": true}),
            };
            assert_eq!(actual, case.expected, "{}", case.name);
        }
    }

    #[test]
    fn default_policy_is_explicit_and_round_trips() {
        let policy = default_profile_policy();
        let facts = ProfileAudienceFacts {
            audiences: vec![ProfileAudience::Requester],
            groups: vec![],
        };
        let all = policy.disclosure[0].fields.clone();
        assert_eq!(
            evaluate_profile_disclosure(Some(&policy), Some(&facts), Some(&all))
                .unwrap()
                .fields,
            all
        );
        assert!(evaluate_profile_disclosure(None, Some(&facts), Some(&all)).is_err());
        let encoded = serde_json::to_value(&policy).unwrap();
        assert_eq!(
            serde_json::from_value::<ProfilePolicy>(encoded).unwrap(),
            policy
        );
        assert!(serde_json::to_value(ProfileAudience::Group("*".into())).is_err());
    }
}
