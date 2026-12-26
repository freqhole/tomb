use serde::{Deserialize, Deserializer, Serialize};
use zod_gen::{zod_number, zod_object, zod_string, ZodSchema};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[non_exhaustive]
pub struct Envelope {
    pub id: String,
    pub rev: u64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    pub v: u32,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub hlc: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

#[derive(Deserialize)]
struct RawEnvelope {
    id: String,
    rev: u64,
    updated_at: i64,
    #[serde(default)]
    deleted_at: Option<i64>,
    v: u32,
    #[serde(default)]
    hlc: String,
    #[serde(default)]
    origin: Option<String>,
}

impl TryFrom<RawEnvelope> for Envelope {
    type Error = &'static str;

    fn try_from(raw: RawEnvelope) -> Result<Self, Self::Error> {
        if raw.id.is_empty() {
            return Err("record id must not be empty");
        }
        if raw.v == 0 {
            return Err("record version must be at least one");
        }
        Ok(Self {
            id: raw.id,
            rev: raw.rev,
            updated_at: raw.updated_at,
            deleted_at: raw.deleted_at,
            v: raw.v,
            hlc: raw.hlc,
            origin: raw.origin,
        })
    }
}

impl<'de> Deserialize<'de> for Envelope {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawEnvelope::deserialize(deserializer)?;
        Self::try_from(raw).map_err(serde::de::Error::custom)
    }
}

impl Envelope {
    pub fn new(id: impl Into<String>, now: i64) -> Result<Self, &'static str> {
        let id = id.into();
        if id.is_empty() {
            return Err("record id must not be empty");
        }
        Ok(Self {
            id,
            rev: 0,
            updated_at: now,
            deleted_at: None,
            v: 1,
            hlc: String::new(),
            origin: None,
        })
    }

    pub fn is_deleted(&self) -> bool {
        self.deleted_at.is_some()
    }
}

impl ZodSchema for Envelope {
    fn zod_schema() -> String {
        let safe_integer = format!(
            "{}.int().nonnegative().max(Number.MAX_SAFE_INTEGER)",
            zod_number()
        );
        let version = format!("{}.int().min(1).max(0xffffffff)", zod_number());
        zod_object(&[
            ("id", &format!("{}.min(1)", zod_string())),
            ("rev", &safe_integer),
            ("updated_at", &safe_integer),
            ("deleted_at", &format!("{}.nullable()", safe_integer)),
            ("v", &version),
            ("hlc", &format!("{}.optional()", zod_string())),
            ("origin", &format!("{}.nullish()", zod_string())),
        ])
    }
}

pub fn bump_rev(envelope: &mut Envelope, now: i64) {
    envelope.rev = envelope.rev.saturating_add(1);
    envelope.updated_at = now;
}

pub fn tombstone(envelope: &mut Envelope, now: i64) {
    if envelope.is_deleted() {
        return;
    }
    envelope.deleted_at = Some(now);
    bump_rev(envelope, now);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bump_and_tombstone_keep_the_record_and_are_idempotent() {
        let mut envelope = Envelope::new("record-1", 10).unwrap();
        bump_rev(&mut envelope, 20);
        assert_eq!(envelope.rev, 1);
        assert_eq!(envelope.updated_at, 20);

        tombstone(&mut envelope, 30);
        assert_eq!(envelope.deleted_at, Some(30));
        assert_eq!(envelope.rev, 2);
        assert_eq!(envelope.updated_at, 30);
        let deleted = envelope.clone();
        tombstone(&mut envelope, 40);
        assert_eq!(envelope, deleted);
    }

    #[test]
    fn deleted_at_is_always_serialized_as_null_or_a_timestamp() {
        let envelope = Envelope::new("record-1", 10).unwrap();
        assert_eq!(
            serde_json::to_value(envelope).unwrap()["deleted_at"],
            serde_json::Value::Null
        );
    }

    #[test]
    fn rejects_empty_ids_and_zero_versions() {
        assert!(Envelope::new("", 0).is_err());
        assert!(
            serde_json::from_str::<Envelope>(r#"{"id":"x","rev":0,"updated_at":0,"v":0}"#).is_err()
        );
    }
}
