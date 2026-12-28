//! ordered profile-field authorization, using only caller-supplied audience facts.
//! this selects fields, not values or app listings; `apps` still requires per-app opt-in.

use serde::{de, Deserialize, Deserializer, Serialize, Serializer};

pub const PROFILE_DISPLAY_NAME_MAX_CHARS: usize = 64;
pub const PROFILE_BIO_MAX_CHARS: usize = 500;
pub const PROFILE_BIO_MAX_LINES: usize = 8;
pub const PROFILE_AVATAR_MAX_BYTES: usize = 1_474_560;
pub const PROFILE_HANDLE_MIN_CHARS: usize = 2;
pub const PROFILE_HANDLE_MAX_CHARS: usize = 32;
pub const PROFILE_PRESENTATION_NAMESPACE: &str = "presentation";
pub const PROFILE_STATUS_MAX_CHARS: usize = 80;
/// the most code points one status emoji grapheme may carry (a long zwj family sequence fits).
pub const PROFILE_STATUS_EMOJI_MAX_CODE_POINTS: usize = 16;

/// a short line shown next to a name; `clear_at` (unix milliseconds) is when the owner's clock
/// removes it. `validate_status` is the only way to build one from untrusted input.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, zod_gen_derive::ZodSchema)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct ProfileStatus {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    #[serde(rename = "clearAt", default, skip_serializing_if = "Option::is_none")]
    pub clear_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum ProfileRulesError {
    #[error("profile limit exceeds the shared maximum")]
    InvalidLimit,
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
    #[error("status is too long")]
    StatusTooLong,
    #[error("status contains a control or bidi override character")]
    StatusForbiddenCharacter,
    #[error("status emoji must be one emoji")]
    StatusEmojiInvalid,
    #[error("status clear time must be a future unix millisecond integer")]
    StatusClearAtInvalid,
    #[error("status must be an object with text, emoji and clearAt only")]
    StatusInvalid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct ProfileRules {
    display_name_max_chars: usize,
    bio_max_chars: usize,
    bio_max_lines: usize,
    avatar_max_bytes: usize,
}

impl<'de> Deserialize<'de> for ProfileRules {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(default, deny_unknown_fields)]
        struct Raw {
            display_name_max_chars: usize,
            bio_max_chars: usize,
            bio_max_lines: usize,
            avatar_max_bytes: usize,
        }

        impl Default for Raw {
            fn default() -> Self {
                let defaults = ProfileRules::default();
                Self {
                    display_name_max_chars: defaults.display_name_max_chars,
                    bio_max_chars: defaults.bio_max_chars,
                    bio_max_lines: defaults.bio_max_lines,
                    avatar_max_bytes: defaults.avatar_max_bytes,
                }
            }
        }

        let value = Raw::deserialize(deserializer)?;
        Self::new(
            value.display_name_max_chars,
            value.bio_max_chars,
            value.bio_max_lines,
            value.avatar_max_bytes,
        )
        .map_err(de::Error::custom)
    }
}

impl Default for ProfileRules {
    fn default() -> Self {
        Self {
            display_name_max_chars: PROFILE_DISPLAY_NAME_MAX_CHARS,
            bio_max_chars: PROFILE_BIO_MAX_CHARS,
            bio_max_lines: PROFILE_BIO_MAX_LINES,
            avatar_max_bytes: PROFILE_AVATAR_MAX_BYTES,
        }
    }
}

impl ProfileRules {
    pub fn new(
        display_name_max_chars: usize,
        bio_max_chars: usize,
        bio_max_lines: usize,
        avatar_max_bytes: usize,
    ) -> Result<Self, ProfileRulesError> {
        if display_name_max_chars > PROFILE_DISPLAY_NAME_MAX_CHARS
            || bio_max_chars > PROFILE_BIO_MAX_CHARS
            || bio_max_lines > PROFILE_BIO_MAX_LINES
            || avatar_max_bytes > PROFILE_AVATAR_MAX_BYTES
        {
            return Err(ProfileRulesError::InvalidLimit);
        }
        Ok(Self {
            display_name_max_chars,
            bio_max_chars,
            bio_max_lines,
            avatar_max_bytes,
        })
    }

    pub fn intersect(&self, other: &Self) -> Self {
        Self {
            display_name_max_chars: self
                .display_name_max_chars
                .min(other.display_name_max_chars),
            bio_max_chars: self.bio_max_chars.min(other.bio_max_chars),
            bio_max_lines: self.bio_max_lines.min(other.bio_max_lines),
            avatar_max_bytes: self.avatar_max_bytes.min(other.avatar_max_bytes),
        }
    }

    pub fn validate_display_name(&self, value: &str) -> Result<String, ProfileRulesError> {
        let value = validate_display_name(value)?;
        if value.chars().count() > self.display_name_max_chars {
            return Err(ProfileRulesError::DisplayNameTooLong);
        }
        Ok(value)
    }

    pub fn validate_bio(&self, value: &str) -> Result<String, ProfileRulesError> {
        let value = validate_bio(value)?;
        if value.chars().count() > self.bio_max_chars {
            return Err(ProfileRulesError::BioTooLong);
        }
        if value.split('\n').count() > self.bio_max_lines {
            return Err(ProfileRulesError::BioTooManyLines);
        }
        Ok(value)
    }

    pub fn validate_avatar(&self, value: &str) -> Result<(), ProfileRulesError> {
        validate_avatar(value)?;
        if value.len() > self.avatar_max_bytes {
            return Err(ProfileRulesError::AvatarTooLarge);
        }
        Ok(())
    }

    pub fn validate_handle(&self, value: &str) -> Result<String, ProfileRulesError> {
        validate_handle(value)
    }

    /// checks a status; with `now`, a `clearAt` must also lie in the future.
    pub fn validate_status(
        &self,
        value: &serde_json::Value,
        now: Option<i64>,
    ) -> Result<ProfileStatus, ProfileRulesError> {
        validate_status(value, now)
    }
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

/// a status is `{ text, emoji?, clearAt? }` and nothing else. text follows the display name
/// character rules, is trimmed and holds at most 80 code points; it may be empty only when an
/// emoji is set. the emoji is one grapheme by a dependency-free rule shared with ts:
/// `base (extender | zwj base)*`, where a regional indicator base takes exactly one more regional
/// indicator. `clearAt` is a positive safe integer, and later than `now` when `now` is given.
pub fn validate_status(
    value: &serde_json::Value,
    now: Option<i64>,
) -> Result<ProfileStatus, ProfileRulesError> {
    use serde_json::Value;
    let Value::Object(map) = value else {
        return Err(ProfileRulesError::StatusInvalid);
    };
    if map
        .keys()
        .any(|key| !matches!(key.as_str(), "text" | "emoji" | "clearAt" | "via"))
    {
        return Err(ProfileRulesError::StatusInvalid);
    }
    if map
        .get("via")
        .is_some_and(|value| !matches!(value, Value::String(_)))
    {
        return Err(ProfileRulesError::StatusInvalid);
    }
    let Some(Value::String(text)) = map.get("text") else {
        return Err(ProfileRulesError::StatusInvalid);
    };
    if text.chars().any(forbidden_text_character) {
        return Err(ProfileRulesError::StatusForbiddenCharacter);
    }
    let normalized = text.trim();
    if normalized.chars().count() > PROFILE_STATUS_MAX_CHARS {
        return Err(ProfileRulesError::StatusTooLong);
    }
    let emoji = match map.get("emoji") {
        None => None,
        Some(Value::String(emoji)) if one_emoji_grapheme(emoji) => Some(emoji.clone()),
        Some(_) => return Err(ProfileRulesError::StatusEmojiInvalid),
    };
    if normalized.is_empty() && emoji.is_none() {
        return Err(ProfileRulesError::StatusInvalid);
    }
    let clear_at = match map.get("clearAt") {
        None => None,
        Some(Value::Number(number)) => {
            let at = number.as_i64().or_else(|| {
                number
                    .as_f64()
                    .filter(|at| at.fract() == 0.0 && at.abs() <= MAX_SAFE_INTEGER as f64)
                    .map(|at| at as i64)
            });
            match at {
                Some(at) if at > 0 && at <= MAX_SAFE_INTEGER && now.is_none_or(|now| at > now) => {
                    Some(at)
                }
                _ => return Err(ProfileRulesError::StatusClearAtInvalid),
            }
        }
        Some(_) => return Err(ProfileRulesError::StatusClearAtInvalid),
    };
    Ok(ProfileStatus {
        text: normalized.to_owned(),
        emoji,
        clear_at,
        via: None,
    })
}

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const ZWJ: char = '\u{200d}';

fn regional_indicator(ch: char) -> bool {
    ('\u{1f1e6}'..='\u{1f1ff}').contains(&ch)
}

fn emoji_extender(ch: char) -> bool {
    matches!(ch,
        '\u{fe00}'..='\u{fe0f}'
        | '\u{1f3fb}'..='\u{1f3ff}'
        | '\u{20e3}'
        | '\u{e0020}'..='\u{e007f}'
        | '\u{0300}'..='\u{036f}')
}

fn emoji_base(ch: char) -> bool {
    ch != ZWJ && !emoji_extender(ch) && !forbidden_text_character(ch) && !ch.is_whitespace()
}

fn one_emoji_grapheme(value: &str) -> bool {
    let chars: Vec<char> = value.chars().collect();
    if chars.is_empty() || chars.len() > PROFILE_STATUS_EMOJI_MAX_CODE_POINTS {
        return false;
    }
    let mut index = 0;
    let base = |index: &mut usize| {
        let Some(&ch) = chars.get(*index).filter(|ch| emoji_base(**ch)) else {
            return false;
        };
        *index += 1;
        if regional_indicator(ch) {
            if !chars
                .get(*index)
                .is_some_and(|next| regional_indicator(*next))
            {
                return false;
            }
            *index += 1;
        }
        true
    };
    if !base(&mut index) {
        return false;
    }
    while let Some(&ch) = chars.get(index) {
        if emoji_extender(ch) {
            index += 1;
        } else if ch == ZWJ {
            index += 1;
            if !base(&mut index) {
                return false;
            }
        } else {
            return false;
        }
    }
    true
}

pub fn validate_avatar(value: &str) -> Result<(), ProfileRulesError> {
    if value.len() > PROFILE_AVATAR_MAX_BYTES {
        return Err(ProfileRulesError::AvatarTooLarge);
    }
    if is_avatar_reference(value) {
        return Ok(());
    }
    if let Some(rest) = value.strip_prefix("data:") {
        if let Some((metadata, payload)) = rest.split_once(',') {
            if metadata
                .rsplit_once(';')
                .is_some_and(|(_, encoding)| encoding.eq_ignore_ascii_case("base64"))
                && !metadata
                    .chars()
                    .any(|ch| ch.is_control() || ch.is_whitespace())
                && valid_base64(payload)
            {
                return Ok(());
            }
        }
    }
    Err(ProfileRulesError::AvatarInvalid)
}

pub(crate) fn is_avatar_reference(value: &str) -> bool {
    value
        .strip_prefix("blake3:")
        .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

fn valid_base64(payload: &str) -> bool {
    let bytes = payload.as_bytes();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return false;
    }
    let padding = bytes.iter().rev().take_while(|byte| **byte == b'=').count();
    if padding > 2 {
        return false;
    }
    let data = &bytes[..bytes.len() - padding];
    let decode = |byte: u8| match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    };
    if !data.iter().all(|byte| decode(*byte).is_some()) {
        return false;
    }
    match (padding, data.last().and_then(|byte| decode(*byte))) {
        (0, _) => true,
        (1, Some(last)) => last & 0b11 == 0,
        (2, Some(last)) => last & 0b1111 == 0,
        _ => false,
    }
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
            Self::Ext(namespace) if !namespace.is_empty() => {
                serializer.serialize_str(&format!("ext:{namespace}"))
            }
            Self::Ext(_) => Err(serde::ser::Error::custom("empty profile namespace")),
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
    if policy.disclosure.iter().any(|rule| {
        matches!(&rule.audience, ProfileAudience::Group(id) if id.is_empty() || id == "*")
            || rule.fields.iter().any(invalid_profile_field)
    }) || allowed.iter().any(invalid_profile_field)
    {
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
                if allowed
                    .iter()
                    .any(|allowed| equivalent_field(field, allowed))
                    && !fields.contains(field)
                {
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

pub(in crate::social) fn invalid_profile_field(field: &ProfileField) -> bool {
    matches!(field, ProfileField::Ext(namespace) if namespace.is_empty())
}

pub(in crate::social) fn equivalent_field(left: &ProfileField, right: &ProfileField) -> bool {
    left == right
        || matches!(
            (left, right),
            (ProfileField::Accent, ProfileField::Ext(namespace))
                | (ProfileField::Ext(namespace), ProfileField::Accent)
                if namespace == PROFILE_PRESENTATION_NAMESPACE
        )
}

#[cfg(test)]
mod tests;
