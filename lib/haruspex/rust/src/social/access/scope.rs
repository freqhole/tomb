//! app authorization scopes and portable grant records.

use serde::{de, Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::record::Extra;

mod grant;
pub use grant::{grants_from_records, grants_from_records_with_policy};

pub(super) fn deserialize_timestamp<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<i64, D::Error> {
    let value = Value::deserialize(deserializer)?;
    timestamp_from_value(&value).ok_or_else(|| de::Error::custom("invalid timestamp"))
}

fn deserialize_optional_timestamp<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<i64>, D::Error> {
    let value = Option::<Value>::deserialize(deserializer)?;
    value
        .map(|value| {
            timestamp_from_value(&value).ok_or_else(|| de::Error::custom("invalid timestamp"))
        })
        .transpose()
}

fn timestamp_from_value(value: &Value) -> Option<i64> {
    let number = value.as_number()?;
    if let Some(integer) = number.as_i64() {
        return Some(integer);
    }
    let float = number.as_f64()?;
    if float.fract() == 0.0 && float.abs() <= 9_007_199_254_740_991.0 {
        Some(float as i64)
    } else {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
#[non_exhaustive]
pub enum Scope {
    Dataset {
        name: String,
    },
    ExtNamespace {
        namespace: String,
    },
    /// a named app action such as `wall:paint`, declared by the host's trusted
    /// app composition. never granted by family or extension-owner defaults.
    Action {
        name: String,
    },
}

impl Scope {
    pub fn action(name: impl Into<String>) -> Self {
        Scope::Action { name: name.into() }
    }

    /// a known dataset, a non-empty namespace or a well-formed action name.
    pub fn is_valid(&self) -> bool {
        super::rules::valid_scope(self)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum Verb {
    Read,
    Write,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct Caller {
    pub app: String,
}

impl Caller {
    pub fn new(app: impl Into<String>) -> Self {
        Self { app: app.into() }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct ScopedVerb {
    pub scope: Scope,
    pub verb: Verb,
}

impl ScopedVerb {
    pub fn new(scope: Scope, verb: Verb) -> Self {
        Self { scope, verb }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct AppGrantBody {
    pub app: String,
    pub scopes: Vec<ScopedVerb>,
    #[serde(deserialize_with = "deserialize_timestamp")]
    pub granted_at: i64,
    #[serde(deserialize_with = "deserialize_optional_timestamp")]
    pub expires_at: Option<i64>,
    #[serde(default, flatten)]
    unknown_fields: Extra,
}

impl Eq for AppGrantBody {}

impl AppGrantBody {
    pub fn new(
        app: impl Into<String>,
        scopes: Vec<ScopedVerb>,
        granted_at: i64,
        expires_at: Option<i64>,
    ) -> Self {
        Self {
            app: app.into(),
            scopes,
            granted_at,
            expires_at,
            unknown_fields: Extra::default(),
        }
    }

    pub(super) fn valid_fields(&self) -> bool {
        !self.app.is_empty()
            && super::rules::valid_timestamp(self.granted_at)
            && self.expires_at.is_none_or(|expiry| {
                super::rules::valid_timestamp(expiry) && expiry > self.granted_at
            })
            && self
                .scopes
                .iter()
                .all(|entry| super::rules::valid_scope(&entry.scope))
    }

    pub(super) fn authorizable(&self) -> bool {
        self.valid_fields() && !self.unknown_fields.was_dropped() && self.unknown_fields.is_empty()
    }
}
