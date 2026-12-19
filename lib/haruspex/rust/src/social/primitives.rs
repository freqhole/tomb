//! validated social identifiers and millisecond timestamps.

use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use zod_gen::{zod_number, zod_string, ZodSchema};

use crate::identity::PeerKey;

macro_rules! opaque_id {
    ($name:ident) => {
        #[derive(Debug, Clone, PartialEq, Eq, Hash)]
        #[non_exhaustive]
        pub struct $name(String);

        impl $name {
            /// creates an identifier from any nonempty string, preserving it exactly.
            pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
                let value = value.into();
                if value.is_empty() {
                    return Err("identifier must not be empty");
                }
                Ok(Self(value))
            }

            /// returns the identifier's exact string representation.
            pub fn as_str(&self) -> &str {
                &self.0
            }

            /// consumes the identifier and returns its exact string representation.
            pub fn into_string(self) -> String {
                self.0
            }
        }

        impl Serialize for $name {
            fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
            where
                S: Serializer,
            {
                serializer.serialize_str(&self.0)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: Deserializer<'de>,
            {
                let value = String::deserialize(deserializer)?;
                Self::new(value).map_err(de::Error::custom)
            }
        }
    };
}

opaque_id!(RecordId);
opaque_id!(RequestId);
opaque_id!(EffectId);

impl ZodSchema for RequestId {
    fn zod_schema() -> String {
        format!("{}.min(1)", zod_string())
    }
}

impl ZodSchema for RecordId {
    fn zod_schema() -> String {
        format!("{}.min(1)", zod_string())
    }
}

impl ZodSchema for EffectId {
    fn zod_schema() -> String {
        format!("{}.min(1)", zod_string())
    }
}

impl ZodSchema for PeerKey {
    fn zod_schema() -> String {
        format!("{}.min(1)", zod_string())
    }
}

/// largest integer exactly representable by JavaScript's number type.
pub const MAX_UNIX_MILLIS: i64 = 9_007_199_254_740_991;

/// nonnegative Unix milliseconds within JavaScript's safe-integer range.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[non_exhaustive]
pub struct UnixMillis(i64);

impl UnixMillis {
    /// validates and stores Unix milliseconds.
    pub fn new(value: i64) -> Result<Self, &'static str> {
        if !(0..=MAX_UNIX_MILLIS).contains(&value) {
            return Err("Unix milliseconds must be a nonnegative safe integer");
        }
        Ok(Self(value))
    }

    /// returns the exact millisecond value.
    pub fn get(self) -> i64 {
        self.0
    }
}

impl Serialize for UnixMillis {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_i64(self.0)
    }
}

impl<'de> Deserialize<'de> for UnixMillis {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct MillisVisitor;

        impl<'de> de::Visitor<'de> for MillisVisitor {
            type Value = UnixMillis;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a nonnegative safe integer")
            }

            fn visit_i64<E: de::Error>(self, value: i64) -> Result<Self::Value, E> {
                UnixMillis::new(value).map_err(E::custom)
            }

            fn visit_u64<E: de::Error>(self, value: u64) -> Result<Self::Value, E> {
                let value = i64::try_from(value).map_err(E::custom)?;
                UnixMillis::new(value).map_err(E::custom)
            }

            fn visit_f64<E: de::Error>(self, value: f64) -> Result<Self::Value, E> {
                if !value.is_finite()
                    || value.fract() != 0.0
                    || !(0.0..=MAX_UNIX_MILLIS as f64).contains(&value)
                {
                    return Err(E::custom(
                        "Unix milliseconds must be a nonnegative safe integer",
                    ));
                }
                Ok(UnixMillis(value as i64))
            }
        }

        deserializer.deserialize_any(MillisVisitor)
    }
}

impl ZodSchema for UnixMillis {
    fn zod_schema() -> String {
        format!("{}.int().min(0).max(Number.MAX_SAFE_INTEGER)", zod_number())
    }
}

#[cfg(test)]
mod tests {
    use super::{EffectId, RecordId, RequestId, UnixMillis, MAX_UNIX_MILLIS};

    #[test]
    fn opaque_ids_validate_and_preserve_exact_values() {
        macro_rules! assert_id {
            ($type:ty) => {{
                assert!(<$type>::new("").is_err());
                for value in ["  ", "雪"] {
                    let id = <$type>::new(value).unwrap();
                    assert_eq!(id.as_str(), value);
                    assert_eq!(serde_json::to_value(&id).unwrap(), value);
                    assert_eq!(
                        serde_json::from_value::<$type>(serde_json::json!(value)).unwrap(),
                        id
                    );
                }
                assert!(serde_json::from_value::<$type>(serde_json::json!("")).is_err());
                assert!(serde_json::from_value::<$type>(serde_json::json!(42)).is_err());
                assert!(serde_json::from_value::<$type>(serde_json::json!(null)).is_err());
            }};
        }

        assert_id!(RecordId);
        assert_id!(RequestId);
        assert_id!(EffectId);
    }

    #[test]
    fn unix_millis_round_trips_boundaries_and_rejects_invalid_values() {
        for value in [0, MAX_UNIX_MILLIS] {
            let millis = UnixMillis::new(value).unwrap();
            assert_eq!(millis.get(), value);
            assert_eq!(
                serde_json::to_value(millis).unwrap(),
                serde_json::json!(value)
            );
            assert_eq!(
                serde_json::from_value::<UnixMillis>(serde_json::json!(value)).unwrap(),
                millis
            );
        }
        for value in ["0.0", "-0.0", "1e3", "9007199254740991.0"] {
            let millis: UnixMillis = serde_json::from_str(value).unwrap();
            let number: f64 = serde_json::from_str(value).unwrap();
            assert_eq!(millis.get() as f64, number);
        }

        assert!(UnixMillis::new(-1).is_err());
        assert!(UnixMillis::new(MAX_UNIX_MILLIS + 1).is_err());
        for invalid in [
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!(MAX_UNIX_MILLIS + 1),
        ] {
            assert!(serde_json::from_value::<UnixMillis>(invalid).is_err());
        }
    }
}
