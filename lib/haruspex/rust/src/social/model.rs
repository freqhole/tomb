//! data records for social requests and relay outcomes.

use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

use crate::identity::PeerKey;
use crate::record::{Envelope, Ext, Extra, MAX_EXTRA_BYTES, MAX_EXTRA_DEPTH};

use super::{RequestId, UnixMillis, MAX_UNIX_MILLIS};

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum FriendRequestStatus {
    Pending,
    Accepted,
    AcceptedPendingAck,
    Rejected,
    Expired,
    Unknown(String),
}

impl FriendRequestStatus {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Pending => "pending",
            Self::Accepted => "accepted",
            Self::AcceptedPendingAck => "accepted-pending-ack",
            Self::Rejected => "rejected",
            Self::Expired => "expired",
            Self::Unknown(value) => value,
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "pending" => Self::Pending,
            "accepted" => Self::Accepted,
            "accepted-pending-ack" => Self::AcceptedPendingAck,
            "rejected" => Self::Rejected,
            "expired" => Self::Expired,
            _ => Self::Unknown(value.to_string()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum FriendOutcome {
    Accepted,
    Rejected,
    Unknown(String),
}

impl FriendOutcome {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Accepted => "accepted",
            Self::Rejected => "rejected",
            Self::Unknown(value) => value,
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "accepted" => Self::Accepted,
            "rejected" => Self::Rejected,
            _ => Self::Unknown(value.to_string()),
        }
    }
}

macro_rules! string_wire {
    ($ty:ty) => {
        impl Serialize for $ty {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                if Self::parse(self.as_str()) != *self {
                    return Err(serde::ser::Error::custom(
                        "unknown value matches a known value",
                    ));
                }
                serializer.serialize_str(self.as_str())
            }
        }

        impl<'de> Deserialize<'de> for $ty {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                Ok(Self::parse(&String::deserialize(deserializer)?))
            }
        }
    };
}

string_wire!(FriendRequestStatus);
string_wire!(FriendOutcome);

fn validate_envelope(envelope: &Envelope) -> Result<(), &'static str> {
    if envelope.id.is_empty() {
        return Err("record id must not be empty");
    }
    if envelope.v == 0 {
        return Err("record version must be at least one");
    }
    if envelope.rev > MAX_UNIX_MILLIS as u64 {
        return Err("record revision must be a nonnegative safe integer");
    }
    UnixMillis::new(envelope.updated_at)?;
    if let Some(deleted_at) = envelope.deleted_at {
        UnixMillis::new(deleted_at)?;
    }
    Ok(())
}

fn validate_peer_key(key: &PeerKey) -> Result<(), &'static str> {
    key.canonical_text()
        .map(|_| ())
        .map_err(|_| "invalid peer key")
}

fn validate_accent(value: Option<i64>) -> Result<(), &'static str> {
    if value.is_some_and(|value| !(-MAX_UNIX_MILLIS..=MAX_UNIX_MILLIS).contains(&value)) {
        Err("accent color must be a signed safe integer")
    } else {
        Ok(())
    }
}

// serde's integer types reject decimal notation even when its value is integral.
#[derive(Deserialize)]
#[serde(transparent)]
struct SignedInteger(#[serde(deserialize_with = "signed_integer")] i64);

fn signed_integer<'de, D: Deserializer<'de>>(deserializer: D) -> Result<i64, D::Error> {
    struct IntegerVisitor;
    impl<'de> de::Visitor<'de> for IntegerVisitor {
        type Value = i64;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a signed safe integer")
        }

        fn visit_i64<E: de::Error>(self, value: i64) -> Result<i64, E> {
            validate_accent(Some(value)).map_err(E::custom)?;
            Ok(value)
        }

        fn visit_u64<E: de::Error>(self, value: u64) -> Result<i64, E> {
            self.visit_i64(i64::try_from(value).map_err(E::custom)?)
        }

        fn visit_f64<E: de::Error>(self, value: f64) -> Result<i64, E> {
            if value.is_finite()
                && value.fract() == 0.0
                && (-(MAX_UNIX_MILLIS as f64)..=MAX_UNIX_MILLIS as f64).contains(&value)
            {
                Ok(value as i64)
            } else {
                Err(E::custom("expected a signed safe integer"))
            }
        }
    }
    deserializer.deserialize_any(IntegerVisitor)
}

fn json_depth(value: &Value) -> usize {
    match value {
        Value::Array(values) => 1 + values.iter().map(json_depth).max().unwrap_or_default(),
        Value::Object(values) => 1 + values.values().map(json_depth).max().unwrap_or_default(),
        _ => 0,
    }
}

fn check_bag<T: Serialize>(bag: &T) -> Result<Value, String> {
    let value = serde_json::to_value(bag).map_err(|error| error.to_string())?;
    let size = serde_json::to_vec(&value)
        .map_err(|error| error.to_string())?
        .len();
    if size > MAX_EXTRA_BYTES || json_depth(&value) > MAX_EXTRA_DEPTH {
        return Err("record data exceeds size or depth limit".into());
    }
    Ok(value)
}

fn take_required<T: serde::de::DeserializeOwned>(
    map: &mut Map<String, Value>,
    name: &'static str,
) -> Result<T, String> {
    let value = map
        .remove(name)
        .ok_or_else(|| format!("missing field `{name}`"))?;
    serde_json::from_value(value).map_err(|error| format!("{name}: {error}"))
}

fn take_optional<T: serde::de::DeserializeOwned>(
    map: &mut Map<String, Value>,
    name: &'static str,
) -> Result<Option<T>, String> {
    map.remove(name)
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| format!("{name}: {error}"))
        .map(Option::flatten)
}

fn take_envelope(map: &mut Map<String, Value>) -> Result<Envelope, String> {
    let id: String = take_required(map, "id")?;
    let rev: UnixMillis = take_required(map, "rev")?;
    let updated_at: UnixMillis = take_required(map, "updated_at")?;
    let deleted_at: Option<UnixMillis> = take_optional(map, "deleted_at")?;
    let v: UnixMillis = take_required(map, "v")?;
    let v = u32::try_from(v.get()).map_err(|_| "record version exceeds u32 range")?;
    let mut envelope = Envelope::new(id, updated_at.get()).map_err(str::to_string)?;
    envelope.rev = rev.get() as u64;
    envelope.deleted_at = deleted_at.map(UnixMillis::get);
    envelope.v = v;
    validate_envelope(&envelope).map_err(str::to_string)?;
    Ok(envelope)
}

fn take_bags(map: &mut Map<String, Value>) -> Result<(Ext, Extra), String> {
    let ext: Ext = map
        .remove("ext")
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| format!("ext: {error}"))?
        .unwrap_or_default();
    let extra: Extra = map
        .remove("extra")
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| format!("extra: {error}"))?
        .unwrap_or_default();
    if ext.was_dropped() {
        return Err("ext was dropped because it exceeded size or depth limits".into());
    }
    if extra.was_dropped() {
        return Err("extra was dropped because it exceeded size or depth limits".into());
    }
    Ok((ext, extra))
}

// fields left after extracting the wire schema form a separate bounded bag.
macro_rules! social_record {
    ($name:ident { $($field:ident : $kind:ident $ty:ty),* $(,)? }) => {
        #[derive(Debug, Clone, PartialEq)]
        #[non_exhaustive]
        pub struct $name {
            pub envelope: Envelope,
            pub ext: Ext,
            pub extra: Extra,
            $(pub $field: $ty,)*
            unknown_fields: Extra,
        }

        impl $name {
            /// returns unknown top-level wire fields and their drop status.
            pub fn unknown_fields(&self) -> &Extra {
                &self.unknown_fields
            }
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                validate_envelope(&self.envelope).map_err(serde::ser::Error::custom)?;
                if self.ext.was_dropped() || self.extra.was_dropped() {
                    return Err(serde::ser::Error::custom(
                        "record ext or extra was dropped because it exceeded size or depth limits",
                    ));
                }
                $(social_record!(@validate self.$field, $kind)
                    .map_err(serde::ser::Error::custom)?;)*
                let mut map = match check_bag(&self.unknown_fields)
                    .map_err(serde::ser::Error::custom)? {
                    Value::Object(map) => map,
                    _ => unreachable!(),
                };
                let envelope = serde_json::to_value(&self.envelope)
                    .map_err(serde::ser::Error::custom)?;
                if let Value::Object(fields) = envelope {
                    map.extend(fields);
                }
                map.insert("ext".into(), check_bag(&self.ext).map_err(serde::ser::Error::custom)?);
                map.insert("extra".into(), check_bag(&self.extra).map_err(serde::ser::Error::custom)?);
                $(map.insert(stringify!($field).into(),
                    serde_json::to_value(&self.$field).map_err(serde::ser::Error::custom)?);)*
                map.serialize(serializer)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let value = Value::deserialize(deserializer)?;
                let mut map = match value {
                    Value::Object(map) => map,
                    _ => return Err(de::Error::custom("social record must be an object")),
                };
                let envelope = take_envelope(&mut map).map_err(de::Error::custom)?;
                let (ext, extra) = take_bags(&mut map).map_err(de::Error::custom)?;
                $(let $field: $ty = social_record!(@take map, $field, $kind)
                    .map_err(de::Error::custom)?;)*
                let unknown_fields = serde_json::from_value(Value::Object(map))
                    .map_err(de::Error::custom)?;
                Ok(Self { envelope, ext, extra, $($field,)* unknown_fields })
            }
        }
    };
    (@take $map:ident, $field:ident, required) => {
        take_required(&mut $map, stringify!($field))
    };
    (@take $map:ident, $field:ident, optional) => {
        take_optional(&mut $map, stringify!($field))
    };
    (@take $map:ident, $field:ident, accent) => {
        take_optional::<SignedInteger>(&mut $map, stringify!($field))
            .map(|value| value.map(|integer| integer.0))
    };
    (@validate $value:expr, accent) => {
        validate_accent($value)
    };
    (@validate $value:expr, $kind:ident) => {
        Ok::<(), &'static str>(())
    };
}

social_record!(PendingRequest {
    request_id: required RequestId,
    from_node_id: required PeerKey,
    from_username: required String,
    from_bio: required String,
    from_avatar_data_url: required String,
    from_accent_color: accent Option<i64>,
    received_at: required UnixMillis,
    status: required FriendRequestStatus,
    relayed_by: optional Option<PeerKey>,
    expires_at: optional Option<UnixMillis>,
    message: optional Option<String>,
    via: optional Option<String>,
    vouched_by: optional Option<Vec<PeerKey>>,
});

impl PendingRequest {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        envelope: Envelope,
        request_id: RequestId,
        from_node_id: PeerKey,
        from_username: String,
        from_bio: String,
        from_avatar_data_url: String,
        from_accent_color: Option<i64>,
        received_at: UnixMillis,
        status: FriendRequestStatus,
        relayed_by: Option<PeerKey>,
        expires_at: Option<UnixMillis>,
        message: Option<String>,
        via: Option<String>,
        vouched_by: Option<Vec<PeerKey>>,
    ) -> Result<Self, &'static str> {
        validate_envelope(&envelope)?;
        validate_accent(from_accent_color)?;
        validate_peer_key(&from_node_id)?;
        if let Some(peer) = &relayed_by {
            validate_peer_key(peer)?;
        }
        if let Some(peers) = &vouched_by {
            for peer in peers {
                validate_peer_key(peer)?;
            }
        }
        Ok(Self {
            envelope,
            ext: Ext::new(),
            extra: Extra::new(),
            request_id,
            from_node_id,
            from_username,
            from_bio,
            from_avatar_data_url,
            from_accent_color,
            received_at,
            status,
            relayed_by,
            expires_at,
            message,
            via,
            vouched_by,
            unknown_fields: Extra::new(),
        })
    }
}

social_record!(OutboundRequest {
    to_node_id: required PeerKey,
    to_username: required String,
    to_bio: required String,
    to_avatar_data_url: required String,
    to_accent_color: accent Option<i64>,
    sent_at: required UnixMillis,
    expires_at: optional Option<UnixMillis>,
    status: required FriendRequestStatus,
});

impl OutboundRequest {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        envelope: Envelope,
        to_node_id: PeerKey,
        to_username: String,
        to_bio: String,
        to_avatar_data_url: String,
        to_accent_color: Option<i64>,
        sent_at: UnixMillis,
        expires_at: Option<UnixMillis>,
        status: FriendRequestStatus,
    ) -> Result<Self, &'static str> {
        validate_envelope(&envelope)?;
        validate_accent(to_accent_color)?;
        validate_peer_key(&to_node_id)?;
        Ok(Self {
            envelope,
            ext: Ext::new(),
            extra: Extra::new(),
            to_node_id,
            to_username,
            to_bio,
            to_avatar_data_url,
            to_accent_color,
            sent_at,
            expires_at,
            status,
            unknown_fields: Extra::new(),
        })
    }
}

social_record!(RelayedRequest {
    request_id: required RequestId,
    from_node_id: required PeerKey,
    from_username: required String,
    from_bio: required String,
    from_avatar_data_url: required String,
    from_accent_color: accent Option<i64>,
    to_node_id: required PeerKey,
    requested_at: required UnixMillis,
    expires_at: required UnixMillis,
    message: optional Option<String>,
    via: optional Option<String>,
    vouched_by: optional Option<Vec<PeerKey>>,
});

impl RelayedRequest {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        envelope: Envelope,
        request_id: RequestId,
        from_node_id: PeerKey,
        from_username: String,
        from_bio: String,
        from_avatar_data_url: String,
        from_accent_color: Option<i64>,
        to_node_id: PeerKey,
        requested_at: UnixMillis,
        expires_at: UnixMillis,
        message: Option<String>,
        via: Option<String>,
        vouched_by: Option<Vec<PeerKey>>,
    ) -> Result<Self, &'static str> {
        validate_envelope(&envelope)?;
        validate_accent(from_accent_color)?;
        validate_peer_key(&from_node_id)?;
        validate_peer_key(&to_node_id)?;
        if let Some(peers) = &vouched_by {
            for peer in peers {
                validate_peer_key(peer)?;
            }
        }
        Ok(Self {
            envelope,
            ext: Ext::new(),
            extra: Extra::new(),
            request_id,
            from_node_id,
            from_username,
            from_bio,
            from_avatar_data_url,
            from_accent_color,
            to_node_id,
            requested_at,
            expires_at,
            message,
            via,
            vouched_by,
            unknown_fields: Extra::new(),
        })
    }
}

social_record!(RelayedOutcome {
    request_id: required RequestId,
    from_node_id: required PeerKey,
    resolver_node_id: required PeerKey,
    outcome: required FriendOutcome,
    resolver_username: required String,
    resolver_bio: required String,
    resolver_avatar_data_url: required String,
    resolver_accent_color: accent Option<i64>,
    resolved_at: required UnixMillis,
    expires_at: required UnixMillis,
});

impl RelayedOutcome {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        envelope: Envelope,
        request_id: RequestId,
        from_node_id: PeerKey,
        resolver_node_id: PeerKey,
        outcome: FriendOutcome,
        resolver_username: String,
        resolver_bio: String,
        resolver_avatar_data_url: String,
        resolver_accent_color: Option<i64>,
        resolved_at: UnixMillis,
        expires_at: UnixMillis,
    ) -> Result<Self, &'static str> {
        validate_envelope(&envelope)?;
        validate_accent(resolver_accent_color)?;
        validate_peer_key(&from_node_id)?;
        validate_peer_key(&resolver_node_id)?;
        Ok(Self {
            envelope,
            ext: Ext::new(),
            extra: Extra::new(),
            request_id,
            from_node_id,
            resolver_node_id,
            outcome,
            resolver_username,
            resolver_bio,
            resolver_avatar_data_url,
            resolver_accent_color,
            resolved_at,
            expires_at,
            unknown_fields: Extra::new(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn pending_value() -> Value {
        serde_json::from_str::<Value>(include_str!("../../fixtures/record/social-records.json"))
            .unwrap()["pending"]
            .clone()
    }

    fn pending() -> PendingRequest {
        serde_json::from_value(pending_value()).unwrap()
    }

    fn round_trip<T: serde::de::DeserializeOwned + Serialize>(value: Value) {
        let record: T = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(record).unwrap(), value);
    }

    fn records() -> (Value, Value, Value, Value) {
        let pending = pending_value();
        let peer = pending["from_node_id"].clone();
        let base = json!({"id":"request-1","rev":0,"updated_at":1,"deleted_at":null,"v":1,"ext":{},"extra":{}});
        let mut outbound = base.clone();
        outbound.as_object_mut().unwrap().extend(
            json!({
                "to_node_id":peer,"to_username":"b","to_bio":"","to_avatar_data_url":"",
                "to_accent_color":null,"sent_at":1,"expires_at":null,"status":"pending"
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        let mut relay = base.clone();
        relay.as_object_mut().unwrap().extend(
            json!({
                "request_id":"request-1","from_node_id":peer,"from_username":"a","from_bio":"",
                "from_avatar_data_url":"","from_accent_color":-1,"to_node_id":peer,
                "requested_at":1,"expires_at":2,"message":null,"via":null,"vouched_by":null
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        let mut outcome = base;
        outcome.as_object_mut().unwrap().extend(json!({
            "request_id":"request-1","from_node_id":peer,"resolver_node_id":peer,
            "outcome":"accepted","resolver_username":"b","resolver_bio":"",
            "resolver_avatar_data_url":"","resolver_accent_color":null,"resolved_at":1,"expires_at":2
        }).as_object().unwrap().clone());
        (pending, outbound, relay, outcome)
    }

    #[test]
    fn all_records_round_trip_including_shared_fixture() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../fixtures/record/social-records.json"))
                .unwrap();
        round_trip::<PendingRequest>(fixture["pending"].clone());
        round_trip::<OutboundRequest>(fixture["outbound"].clone());
        round_trip::<RelayedRequest>(fixture["relayed_request"].clone());
        round_trip::<RelayedOutcome>(fixture["relayed_outcome"].clone());
    }

    #[test]
    fn unknown_wire_fields_are_separate_from_explicit_extra() {
        let (pending, outbound, relay, outcome) = records();
        for (index, mut value) in [pending, outbound, relay, outcome].into_iter().enumerate() {
            value["envelope"] = json!({"x": 1});
            value["unknown_fields"] = json!([1, 2]);
            value["future"] = json!("top");
            value["extra"] = json!({"future":"inside","envelope":"other"});
            match index {
                0 => round_trip::<PendingRequest>(value),
                1 => round_trip::<OutboundRequest>(value),
                2 => round_trip::<RelayedRequest>(value),
                _ => round_trip::<RelayedOutcome>(value),
            }
        }
    }

    #[test]
    fn unknown_top_level_fields_are_bounded_and_report_drops() {
        let mut value = pending_value();
        value["future"] = json!("x".repeat(MAX_EXTRA_BYTES));
        let record: PendingRequest = serde_json::from_value(value).unwrap();
        assert!(record.unknown_fields().was_dropped());
        assert_eq!(
            serde_json::to_value(record).unwrap()["extra"],
            json!({"future":true})
        );
    }

    #[test]
    fn edits_to_bags_validate_exact_depth_and_size_on_serialization() {
        fn nested(count: usize) -> Value {
            (0..count).fold(json!("x"), |value, _| json!([value]))
        }
        let mut record = pending();
        record.ext.set("deep", nested(7));
        record.extra.insert("deep", nested(7));
        let value = serde_json::to_value(&record).unwrap();
        let reread: PendingRequest = serde_json::from_value(value).unwrap();
        assert!(!reread.ext.was_dropped());
        assert!(!reread.extra.was_dropped());
        record.ext.set("deep", nested(8));
        assert!(serde_json::to_value(&record).is_err());
        record.ext.set("deep", nested(7));
        record.extra.insert("deep", nested(8));
        assert!(serde_json::to_value(&record).is_err());
        record.extra.insert("deep", json!("x"));
        record.ext.set("big", json!("x".repeat(MAX_EXTRA_BYTES)));
        assert!(serde_json::to_value(&record).is_err());
        record.ext = Ext::new();
        record
            .extra
            .insert("big", json!("x".repeat(MAX_EXTRA_BYTES)));
        assert!(serde_json::to_value(&record).is_err());
    }

    #[test]
    fn modified_envelope_is_validated_when_serializing_all_records() {
        let (p, o, r, x) = records();
        let mut pending: PendingRequest = serde_json::from_value(p).unwrap();
        let mut outbound: OutboundRequest = serde_json::from_value(o).unwrap();
        let mut relay: RelayedRequest = serde_json::from_value(r).unwrap();
        let mut outcome: RelayedOutcome = serde_json::from_value(x).unwrap();
        macro_rules! invalid {
            ($record:ident) => {{
                let original = $record.envelope.clone();
                $record.envelope.id.clear();
                assert!(serde_json::to_value(&$record).is_err());
                $record.envelope = original.clone();
                $record.envelope.v = 0;
                assert!(serde_json::to_value(&$record).is_err());
                $record.envelope = original.clone();
                $record.envelope.rev = MAX_UNIX_MILLIS as u64 + 1;
                assert!(serde_json::to_value(&$record).is_err());
                $record.envelope = original.clone();
                $record.envelope.updated_at = -1;
                assert!(serde_json::to_value(&$record).is_err());
                $record.envelope = original;
                $record.envelope.deleted_at = Some(MAX_UNIX_MILLIS + 1);
                assert!(serde_json::to_value(&$record).is_err());
            }};
        }
        invalid!(pending);
        invalid!(outbound);
        invalid!(relay);
        invalid!(outcome);
    }

    #[test]
    fn integer_notation_is_accepted_and_invalid_numbers_rejected() {
        for field in ["rev", "updated_at", "deleted_at", "received_at"] {
            for number in ["1.0", "1e3", "9007199254740991.0"] {
                let mut value = pending_value();
                value[field] = serde_json::from_str(number).unwrap();
                assert!(
                    serde_json::from_value::<PendingRequest>(value).is_ok(),
                    "{field}: {number}"
                );
            }
            for number in ["-1", "1.5", "9007199254740992", "\"1\""] {
                let mut value = pending_value();
                value[field] = serde_json::from_str(number).unwrap();
                assert!(
                    serde_json::from_value::<PendingRequest>(value).is_err(),
                    "{field}: {number}"
                );
            }
        }
        for number in [
            "1.0",
            "-1e3",
            "-9007199254740991",
            "9007199254740991",
            "-9007199254740991.0",
            "9007199254740991.0",
        ] {
            let mut value = pending_value();
            value["from_accent_color"] = serde_json::from_str(number).unwrap();
            assert!(
                serde_json::from_value::<PendingRequest>(value).is_ok(),
                "{number}"
            );
        }
        for number in [
            "1.5",
            "9007199254740992",
            "-9007199254740992",
            "9223372036854775808",
            "-9223372036854775809.0",
            "-9223372036854777856.0",
            "\"1\"",
        ] {
            let mut value = pending_value();
            value["from_accent_color"] = serde_json::from_str(number).unwrap();
            assert!(
                serde_json::from_value::<PendingRequest>(value).is_err(),
                "{number}"
            );
        }
    }

    #[test]
    fn version_accepts_integral_decimal_and_exponent_within_u32_range() {
        for text in ["1.0", "1e0", "4294967295.0"] {
            let mut value = pending_value();
            value["v"] = serde_json::from_str(text).unwrap();
            assert!(
                serde_json::from_value::<PendingRequest>(value).is_ok(),
                "{text}"
            );
        }
        for text in ["0.0", "-1.0", "1.5", "4294967296.0", "\"1\""] {
            let mut value = pending_value();
            value["v"] = serde_json::from_str(text).unwrap();
            assert!(
                serde_json::from_value::<PendingRequest>(value).is_err(),
                "{text}"
            );
        }
    }

    #[test]
    fn all_record_constructors_and_serializers_validate_accent_colors() {
        let (p, o, r, x) = records();
        let pending: PendingRequest = serde_json::from_value(p).unwrap();
        let outbound: OutboundRequest = serde_json::from_value(o).unwrap();
        let relay: RelayedRequest = serde_json::from_value(r).unwrap();
        let outcome: RelayedOutcome = serde_json::from_value(x).unwrap();
        for color in [
            -MAX_UNIX_MILLIS - 1,
            -MAX_UNIX_MILLIS,
            MAX_UNIX_MILLIS,
            MAX_UNIX_MILLIS + 1,
        ] {
            let valid = (-MAX_UNIX_MILLIS..=MAX_UNIX_MILLIS).contains(&color);
            let (mut pv, mut ov, mut rv, mut xv) = records();
            pv["from_accent_color"] = json!(color);
            ov["to_accent_color"] = json!(color);
            rv["from_accent_color"] = json!(color);
            xv["resolver_accent_color"] = json!(color);
            assert_eq!(serde_json::from_value::<PendingRequest>(pv).is_ok(), valid);
            assert_eq!(serde_json::from_value::<OutboundRequest>(ov).is_ok(), valid);
            assert_eq!(serde_json::from_value::<RelayedRequest>(rv).is_ok(), valid);
            assert_eq!(serde_json::from_value::<RelayedOutcome>(xv).is_ok(), valid);
            let p = PendingRequest::new(
                pending.envelope.clone(),
                pending.request_id.clone(),
                pending.from_node_id.clone(),
                pending.from_username.clone(),
                pending.from_bio.clone(),
                pending.from_avatar_data_url.clone(),
                Some(color),
                pending.received_at,
                pending.status.clone(),
                pending.relayed_by.clone(),
                pending.expires_at,
                pending.message.clone(),
                pending.via.clone(),
                pending.vouched_by.clone(),
            );
            let o = OutboundRequest::new(
                outbound.envelope.clone(),
                outbound.to_node_id.clone(),
                outbound.to_username.clone(),
                outbound.to_bio.clone(),
                outbound.to_avatar_data_url.clone(),
                Some(color),
                outbound.sent_at,
                outbound.expires_at,
                outbound.status.clone(),
            );
            let r = RelayedRequest::new(
                relay.envelope.clone(),
                relay.request_id.clone(),
                relay.from_node_id.clone(),
                relay.from_username.clone(),
                relay.from_bio.clone(),
                relay.from_avatar_data_url.clone(),
                Some(color),
                relay.to_node_id.clone(),
                relay.requested_at,
                relay.expires_at,
                relay.message.clone(),
                relay.via.clone(),
                relay.vouched_by.clone(),
            );
            let x = RelayedOutcome::new(
                outcome.envelope.clone(),
                outcome.request_id.clone(),
                outcome.from_node_id.clone(),
                outcome.resolver_node_id.clone(),
                outcome.outcome.clone(),
                outcome.resolver_username.clone(),
                outcome.resolver_bio.clone(),
                outcome.resolver_avatar_data_url.clone(),
                Some(color),
                outcome.resolved_at,
                outcome.expires_at,
            );
            assert_eq!(p.is_ok(), valid);
            assert_eq!(o.is_ok(), valid);
            assert_eq!(r.is_ok(), valid);
            assert_eq!(x.is_ok(), valid);

            let mut p = pending.clone();
            p.from_accent_color = Some(color);
            let mut o = outbound.clone();
            o.to_accent_color = Some(color);
            let mut r = relay.clone();
            r.from_accent_color = Some(color);
            let mut x = outcome.clone();
            x.resolver_accent_color = Some(color);
            assert_eq!(serde_json::to_value(p).is_ok(), valid);
            assert_eq!(serde_json::to_value(o).is_ok(), valid);
            assert_eq!(serde_json::to_value(r).is_ok(), valid);
            assert_eq!(serde_json::to_value(x).is_ok(), valid);
        }
    }

    #[test]
    fn rejects_invalid_ids_keys_and_versions() {
        for (field, invalid) in [
            ("id", json!("")),
            ("id", json!(1)),
            ("request_id", json!("")),
            ("request_id", json!(1)),
            ("from_node_id", json!("bad")),
            ("v", json!(0)),
        ] {
            let mut value = pending_value();
            value[field] = invalid;
            assert!(
                serde_json::from_value::<PendingRequest>(value).is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn unknown_status_and_outcome_round_trip() {
        let (mut pending, _, _, mut outcome) = records();
        pending["status"] = json!("future-status");
        let parsed: PendingRequest = serde_json::from_value(pending.clone()).unwrap();
        assert!(matches!(parsed.status, FriendRequestStatus::Unknown(_)));
        assert_eq!(serde_json::to_value(parsed).unwrap(), pending);
        outcome["outcome"] = json!("future-outcome");
        let parsed: RelayedOutcome = serde_json::from_value(outcome.clone()).unwrap();
        assert!(matches!(parsed.outcome, FriendOutcome::Unknown(_)));
        assert_eq!(serde_json::to_value(parsed).unwrap(), outcome);
        assert!(serde_json::to_value(FriendOutcome::Unknown("accepted".into())).is_err());
        assert!(serde_json::to_value(FriendRequestStatus::Unknown("accepted".into())).is_err());
    }

    #[test]
    fn missing_optional_fields_normalize_to_null_and_bags_to_empty() {
        let mut value = pending_value();
        for field in [
            "ext",
            "extra",
            "deleted_at",
            "from_accent_color",
            "relayed_by",
            "expires_at",
            "message",
            "via",
            "vouched_by",
        ] {
            value.as_object_mut().unwrap().remove(field);
        }
        let record: PendingRequest = serde_json::from_value(value).unwrap();
        let value = serde_json::to_value(record).unwrap();
        assert_eq!(value["ext"], json!({}));
        assert_eq!(value["extra"], json!({}));
        for field in [
            "deleted_at",
            "from_accent_color",
            "relayed_by",
            "expires_at",
            "message",
            "via",
            "vouched_by",
        ] {
            assert_eq!(value[field], Value::Null);
        }
    }

    #[test]
    fn oversized_explicit_bags_are_rejected_on_read() {
        for field in ["ext", "extra"] {
            let mut value = pending_value();
            value[field] = json!({"pad":"x".repeat(MAX_EXTRA_BYTES)});
            assert!(
                serde_json::from_value::<PendingRequest>(value).is_err(),
                "dropped {field} was accepted"
            );
        }
    }

    #[test]
    fn dropped_explicit_bags_cannot_be_serialized() {
        let mut record = pending();
        record.ext = serde_json::from_value(json!({
            "pad": "x".repeat(MAX_EXTRA_BYTES)
        }))
        .unwrap();
        assert!(record.ext.was_dropped());
        assert!(serde_json::to_value(&record).is_err());

        record.ext = Ext::new();
        record.extra = serde_json::from_value(json!({
            "pad": "x".repeat(MAX_EXTRA_BYTES)
        }))
        .unwrap();
        assert!(record.extra.was_dropped());
        assert!(serde_json::to_value(&record).is_err());
    }
}
