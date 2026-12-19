//! ordered profile-field authorization, using only caller-supplied audience facts.
//! this selects fields, not values or app listings; `apps` still requires per-app opt-in.

use serde::{de, Deserialize, Deserializer, Serialize, Serializer};

pub const PROFILE_DISPLAY_NAME_MAX_CHARS: usize = 64;
pub const PROFILE_BIO_MAX_CHARS: usize = 500;
pub const PROFILE_BIO_MAX_LINES: usize = 8;
pub const PROFILE_AVATAR_MAX_BYTES: usize = 524_288;
pub const PROFILE_HANDLE_MIN_CHARS: usize = 2;
pub const PROFILE_HANDLE_MAX_CHARS: usize = 32;
pub const PROFILE_PRESENTATION_NAMESPACE: &str = "presentation";

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum ProfileRulesError {
    #[error("display name is too long")]
    DisplayNameTooLong,
    #[error("display name contains a control or bidi override character")]
    DisplayNameForbiddenCharacter,
    #[error("bio is too long")]
    BioTooLong,
    #[error("bio has too many lines")]
    BioTooManyLines,
    #[error("bio contains a control or bidi override character")]
    BioForbiddenCharacter,
    #[error("avatar is too large")]
    AvatarTooLarge,
    #[error("avatar must be a blake3 reference or data url")]
    AvatarInvalid,
    #[error("handle is invalid")]
    HandleInvalid,
}

fn forbidden_text_character(ch: char) -> bool {
    ch.is_control()
        || matches!(
            ch,
            '\u{202a}'
                | '\u{202b}'
                | '\u{202c}'
                | '\u{202d}'
                | '\u{202e}'
                | '\u{2066}'
                | '\u{2067}'
                | '\u{2068}'
                | '\u{2069}'
        )
}

pub fn validate_display_name(value: &str) -> Result<String, ProfileRulesError> {
    if value.chars().any(forbidden_text_character) {
        return Err(ProfileRulesError::DisplayNameForbiddenCharacter);
    }
    let normalized = value.trim();
    if normalized.chars().count() > PROFILE_DISPLAY_NAME_MAX_CHARS {
        return Err(ProfileRulesError::DisplayNameTooLong);
    }
    Ok(normalized.to_owned())
}

pub fn validate_bio(value: &str) -> Result<String, ProfileRulesError> {
    if value
        .chars()
        .any(|ch| forbidden_text_character(ch) && ch != '\n')
    {
        return Err(ProfileRulesError::BioForbiddenCharacter);
    }
    let normalized = value.trim();
    if normalized.chars().count() > PROFILE_BIO_MAX_CHARS {
        return Err(ProfileRulesError::BioTooLong);
    }
    if normalized.split('\n').count() > PROFILE_BIO_MAX_LINES {
        return Err(ProfileRulesError::BioTooManyLines);
    }
    Ok(normalized.to_owned())
}

pub fn validate_avatar(value: &str) -> Result<(), ProfileRulesError> {
    if value.len() > PROFILE_AVATAR_MAX_BYTES {
        return Err(ProfileRulesError::AvatarTooLarge);
    }
    if let Some(hex) = value.strip_prefix("blake3:") {
        if hex.len() == 64 && hex.chars().all(|ch| ch.is_ascii_hexdigit()) {
            return Ok(());
        }
        return Err(ProfileRulesError::AvatarInvalid);
    }
    if let Some(rest) = value.strip_prefix("data:") {
        let mut parts = rest.splitn(2, ',');
        let metadata = parts.next().unwrap_or_default();
        let payload = parts.next().ok_or(ProfileRulesError::AvatarInvalid)?;
        if metadata.contains(';')
            && metadata
                .split(';')
                .any(|part| part.eq_ignore_ascii_case("base64"))
            && !payload.is_empty()
        {
            let decoded_len = payload
                .as_bytes()
                .iter()
                .filter(|byte| !matches!(**byte, b' ' | b'\n' | b'\r' | b'\t'))
                .count();
            if decoded_len <= PROFILE_AVATAR_MAX_BYTES {
                return Ok(());
            }
            return Err(ProfileRulesError::AvatarTooLarge);
        }
    }
    Err(ProfileRulesError::AvatarInvalid)
}

pub fn validate_handle(value: &str) -> Result<String, ProfileRulesError> {
    let len = value.len();
    if !(PROFILE_HANDLE_MIN_CHARS..=PROFILE_HANDLE_MAX_CHARS).contains(&len)
        || !value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
        })
    {
        return Err(ProfileRulesError::HandleInvalid);
    }
    Ok(value.to_owned())
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[non_exhaustive]
pub enum ProfileField {
    Name,
    Avatar,
    Bio,
    Accent,
    Apps,
    Ext(String),
}

impl Serialize for ProfileField {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Name => serializer.serialize_str("name"),
            Self::Avatar => serializer.serialize_str("avatar"),
            Self::Bio => serializer.serialize_str("bio"),
            Self::Accent => serializer.serialize_str("accent"),
            Self::Apps => serializer.serialize_str("apps"),
            Self::Ext(namespace) => serializer.serialize_str(&format!("ext:{namespace}")),
        }
    }
}

impl<'de> Deserialize<'de> for ProfileField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        match raw.as_str() {
            "name" => Ok(Self::Name),
            "avatar" => Ok(Self::Avatar),
            "bio" => Ok(Self::Bio),
            "accent" => Ok(Self::Accent),
            "apps" => Ok(Self::Apps),
            _ => raw
                .strip_prefix("ext:")
                .filter(|namespace| !namespace.is_empty())
                .map(|namespace| Self::Ext(namespace.to_owned()))
                .ok_or_else(|| de::Error::custom("unknown profile field")),
        }
    }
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
        ProfileField::Ext(PROFILE_PRESENTATION_NAMESPACE.to_owned()),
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
                    fields.push(field.clone());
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

    #[derive(Deserialize)]
    struct ValidatorCase {
        name: String,
        kind: String,
        value: String,
        accepted: bool,
        normalized: Option<String>,
    }

    #[test]
    fn shared_profile_validator_cases() {
        let cases: Vec<ValidatorCase> =
            serde_json::from_str(include_str!("../../fixtures/profile/validators.json")).unwrap();
        for case in cases {
            let result = match case.kind.as_str() {
                "display_name" => {
                    validate_display_name(&case.value).map(|value| (true, Some(value)))
                }
                "bio" => validate_bio(&case.value).map(|value| (true, Some(value))),
                "avatar" => validate_avatar(&case.value).map(|_| (true, None)),
                "handle" => validate_handle(&case.value).map(|value| (true, Some(value))),
                kind => panic!("unknown validator fixture kind: {kind}"),
            };
            assert_eq!(result.is_ok(), case.accepted, "{}", case.name);
            if let (Ok((_, normalized)), Some(expected)) = (&result, &case.normalized) {
                assert_eq!(
                    normalized.as_deref(),
                    Some(expected.as_str()),
                    "{}",
                    case.name
                );
            }
        }
    }
}
