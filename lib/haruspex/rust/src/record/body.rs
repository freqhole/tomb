use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use zod_gen::ZodSchema;

use super::{Envelope, Ext, ExtRegistry, Extra, RecordLimits};

pub trait RecordBody: Serialize + DeserializeOwned + Clone {
    const KIND: &'static str;
    const V: u32;

    fn validate(&self) -> Result<(), String>;

    fn validate_with_limits(&self, _limits: RecordLimits) -> Result<(), String> {
        self.validate()
    }

    /// propagate the selected registry and limits to any nested extension bags.
    fn validate_with_policy(
        &self,
        limits: RecordLimits,
        _registry: &ExtRegistry,
    ) -> Result<(), String> {
        self.validate_with_limits(limits)
    }

    fn from_value_with_limits(value: Value, _limits: RecordLimits) -> Result<Self, String> {
        serde_json::from_value(value).map_err(|error| error.to_string())
    }

    fn unknown_fields(&self) -> &Extra;

    fn normalize_legacy_fields(_value: &mut Value) {}

    fn index(&self) -> Vec<(String, String)> {
        Vec::new()
    }
}

#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub struct Enveloped<B: RecordBody> {
    pub envelope: Envelope,
    pub ext: Ext,
    pub extra: Extra,
    pub body: B,
}

impl<B: RecordBody> Enveloped<B> {
    pub fn new(envelope: Envelope, body: B) -> Result<Self, String> {
        Self::with_limits(envelope, body, RecordLimits::default())
    }

    pub fn with_limits(envelope: Envelope, body: B, limits: RecordLimits) -> Result<Self, String> {
        Self::with_policy(envelope, body, limits, &ExtRegistry::standard())
    }

    pub fn with_policy(
        envelope: Envelope,
        body: B,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<Self, String> {
        let value = Self {
            envelope,
            ext: Ext::new_with_limits(limits),
            extra: Extra::new_with_limits(limits),
            body,
        };
        value.validate_with_policy(limits, registry)?;
        Ok(value)
    }

    pub fn validate(&self) -> Result<(), String> {
        self.validate_envelope()?;
        if !self.ext.is_valid() || !self.extra.is_valid() {
            return Err("record data was dropped because it exceeded size or depth limits".into());
        }
        ExtRegistry::standard()
            .validate(B::KIND, &self.ext, self.ext.limits())
            .map_err(|error| format!("invalid record extension: {error:?}"))?;
        self.body.validate_with_limits(self.extra.limits())
    }

    pub fn validate_with_policy(
        &self,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<(), String> {
        self.validate_envelope()?;
        if !self.ext.is_valid_with_limits(limits) || !self.extra.is_valid_with_limits(limits) {
            return Err("record data was dropped because it exceeded size or depth limits".into());
        }
        registry
            .validate(B::KIND, &self.ext, limits)
            .map_err(|error| format!("invalid record extension: {error:?}"))?;
        self.body.validate_with_policy(limits, registry)
    }

    fn validate_envelope(&self) -> Result<(), String> {
        if self.envelope.id.is_empty() {
            return Err("record id must not be empty".into());
        }
        if self.envelope.v == 0 {
            return Err("record version must be at least one".into());
        }
        if self.envelope.v < B::V {
            return Err("record version is older than its body".into());
        }
        if self.envelope.rev > 9_007_199_254_740_991 {
            return Err("record revision must be a nonnegative safe integer".into());
        }
        validate_millis(self.envelope.updated_at)?;
        if let Some(deleted_at) = self.envelope.deleted_at {
            validate_millis(deleted_at)?;
        }
        Ok(())
    }

    pub fn from_value_with_limits(value: Value, limits: RecordLimits) -> Result<Self, String> {
        Self::from_value_with_policy(value, limits, &ExtRegistry::standard())
    }

    pub fn from_value_with_policy(
        value: Value,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<Self, String> {
        let mut fields = value
            .as_object()
            .cloned()
            .ok_or_else(|| "record must be an object".to_owned())?;
        let envelope = serde_json::from_value(Value::Object(
            ["id", "rev", "updated_at", "deleted_at", "v"]
                .into_iter()
                .filter_map(|key| fields.remove(key).map(|value| (key.to_owned(), value)))
                .collect(),
        ))
        .map_err(|error| error.to_string())?;
        let ext = Ext::from_value_with_limits(
            fields
                .remove("ext")
                .unwrap_or_else(|| Value::Object(Default::default())),
            limits,
        );
        let extra = Extra::from_value_with_limits(
            fields
                .remove("extra")
                .unwrap_or_else(|| Value::Object(Default::default())),
            limits,
        );
        let mut body_value = Value::Object(fields);
        B::normalize_legacy_fields(&mut body_value);
        let body = B::from_value_with_limits(body_value, limits)?;
        let value = Self {
            envelope,
            ext,
            extra,
            body,
        };
        value.validate_with_policy(limits, registry)?;
        Ok(value)
    }

    pub fn to_value_with_policy(
        &self,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<Value, String> {
        self.validate_with_policy(limits, registry)?;
        self.wire_value()
    }

    fn wire_value(&self) -> Result<Value, String> {
        let mut fields =
            match serde_json::to_value(&self.body).map_err(|error| error.to_string())? {
                Value::Object(fields) => fields,
                _ => return Err("record body must serialize as an object".into()),
            };
        for (key, value) in [
            ("id", serde_json::to_value(&self.envelope.id)),
            ("rev", serde_json::to_value(self.envelope.rev)),
            ("updated_at", serde_json::to_value(self.envelope.updated_at)),
            ("deleted_at", serde_json::to_value(self.envelope.deleted_at)),
            ("v", serde_json::to_value(self.envelope.v)),
            ("ext", serde_json::to_value(&self.ext)),
            ("extra", serde_json::to_value(&self.extra)),
        ] {
            if fields.contains_key(key) {
                return Err(format!("record body conflicts with reserved field `{key}`"));
            }
            fields.insert(key.to_owned(), value.map_err(|error| error.to_string())?);
        }
        Ok(Value::Object(fields))
    }

    pub fn kind(&self) -> &'static str {
        B::KIND
    }

    pub fn body_version(&self) -> u32 {
        B::V
    }

    pub fn index(&self) -> Vec<(String, String)> {
        self.body.index()
    }

    pub fn unknown_fields(&self) -> &Extra {
        self.body.unknown_fields()
    }
}

impl<B: RecordBody> std::ops::Deref for Enveloped<B> {
    type Target = B;

    fn deref(&self) -> &Self::Target {
        &self.body
    }
}

impl<B: RecordBody> std::ops::DerefMut for Enveloped<B> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.body
    }
}

impl<B> ZodSchema for Enveloped<B>
where
    B: RecordBody + ZodSchema,
{
    fn zod_schema() -> String {
        format!(
            "z.intersection(z.intersection({}, z.object({{ ext: {}, extra: {} }})), {})",
            Envelope::zod_schema(),
            Ext::zod_schema(),
            Extra::zod_schema(),
            B::zod_schema()
        )
    }
}

fn validate_millis(value: i64) -> Result<(), String> {
    if !(0..=9_007_199_254_740_991).contains(&value) {
        return Err("timestamp must be a nonnegative safe integer".into());
    }
    Ok(())
}

impl<B: RecordBody> serde::Serialize for Enveloped<B> {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        self.validate().map_err(serde::ser::Error::custom)?;
        self.wire_value()
            .map_err(serde::ser::Error::custom)?
            .serialize(serializer)
    }
}

impl<'de, B: RecordBody> serde::Deserialize<'de> for Enveloped<B> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        Self::from_value_with_limits(value, RecordLimits::default())
            .map_err(serde::de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
    struct TestBody {
        value: String,
        #[serde(default, flatten)]
        unknown: Extra,
    }

    impl RecordBody for TestBody {
        const KIND: &'static str = "test.record";
        const V: u32 = 1;

        fn validate(&self) -> Result<(), String> {
            if self.unknown.is_valid() {
                Ok(())
            } else {
                Err("unknown fields exceed limits".into())
            }
        }

        fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
            if self.unknown.is_valid_with_limits(limits) {
                Ok(())
            } else {
                Err("unknown fields exceed limits".into())
            }
        }

        fn unknown_fields(&self) -> &Extra {
            &self.unknown
        }
    }

    #[test]
    fn flat_envelopes_keep_unknown_fields_and_future_versions() {
        let value: Value =
            serde_json::from_str(include_str!("../../fixtures/record/enveloped.json")).unwrap();
        let record =
            Enveloped::<TestBody>::from_value_with_limits(value.clone(), RecordLimits::default())
                .unwrap();
        assert_eq!(record.kind(), "test.record");
        assert_eq!(record.body_version(), 1);
        assert_eq!(
            record.unknown_fields().get("future_body"),
            Some(&json!({"kept": true}))
        );
        assert_eq!(serde_json::to_value(record).unwrap(), value);
    }

    #[test]
    fn parameterized_record_limits_reject_oversized_bags() {
        let value = json!({
            "id": "test-1", "rev": 0, "updated_at": 1, "deleted_at": null, "v": 1,
            "ext": {}, "extra": {}, "value": "known", "future": "x".repeat(32)
        });
        assert!(
            Enveloped::<TestBody>::from_value_with_limits(value, RecordLimits::new(16, 8),)
                .is_err()
        );
    }
}
