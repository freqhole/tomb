use super::super::registry::{decode_core, encode_core, KindEntry};
use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

use crate::record::Ext;

pub(crate) const PROFILE_REQUEST: KindEntry =
    KindEntry::new("profile-request", true, 1, decode_core, encode_core);
pub(crate) const PROFILE_RESPONSE: KindEntry =
    KindEntry::new("profile-response", false, 1, decode_core, encode_core);
pub(crate) const IDENTITY_UPDATE: KindEntry =
    KindEntry::new("identity-update", false, 1, decode_core, encode_core);

/// a status on a profile-response: a short line, an optional emoji and when its owner clears it.
/// the owner's profile rules validate it; this type only carries its shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProfileStatusWire {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear_at: Option<i64>,
}

/// an optional additive field: a status this release cannot read is dropped, not the message.
pub(crate) fn deserialize_profile_status<'de, D>(
    deserializer: D,
) -> Result<Option<ProfileStatusWire>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}

pub(crate) fn deserialize_profile_ext<'de, D>(deserializer: D) -> Result<Option<Ext>, D::Error>
where
    D: Deserializer<'de>,
{
    let ext = Option::<Ext>::deserialize(deserializer)?;
    if ext.as_ref().is_some_and(|ext| !valid_profile_ext(ext)) {
        return Err(DeError::custom("invalid profile extension bag"));
    }
    Ok(ext)
}

pub(crate) fn serialize_profile_ext<S>(ext: &Option<Ext>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    if ext.as_ref().is_some_and(|ext| !valid_profile_ext(ext)) {
        return Err(serde::ser::Error::custom("invalid profile extension bag"));
    }
    ext.serialize(serializer)
}

pub(crate) fn valid_profile_ext(ext: &Ext) -> bool {
    if !ext.is_valid() {
        return false;
    }
    const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
    let mut pending: Vec<_> = ext.namespaces().map(|(_, value)| value).collect();
    while let Some(value) = pending.pop() {
        match value {
            Value::Number(number) => {
                let safe = if let Some(value) = number.as_i64() {
                    value.unsigned_abs() <= MAX_SAFE_INTEGER
                } else if let Some(value) = number.as_u64() {
                    value <= MAX_SAFE_INTEGER
                } else {
                    number.as_f64().is_some_and(|value| {
                        value.is_finite()
                            && (value.fract() != 0.0 || value.abs() <= MAX_SAFE_INTEGER as f64)
                    })
                };
                if !safe {
                    return false;
                }
            }
            Value::Array(values) => pending.extend(values),
            Value::Object(values) => pending.extend(values.values()),
            _ => {}
        }
    }
    true
}
