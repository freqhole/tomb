//! convert the frozen gossip format without changing protocol ownership.

use std::collections::BTreeMap;

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    identity::PeerKey,
    protocol::{GossipDigestFriendRequestOutcome, GossipDigestPendingFriendRequest},
    record::{Envelope, ExtRegistry, Extra, RecordLimits},
    social::{RequestId, UnixMillis, MAX_UNIX_MILLIS},
};

use super::super::{Avatar, PartyRef, RelayedOutcome, RelayedRequest};

const LEGACY_BAG: &str = "haruspex.legacy_gossip";

#[derive(Deserialize)]
struct RawGossip<T> {
    #[serde(flatten)]
    known: T,
    #[serde(flatten)]
    unknown: BTreeMap<String, Value>,
}

fn unpack_gossip<T: DeserializeOwned + Serialize>(
    entry: &Value,
) -> Result<(Value, BTreeMap<String, Value>), String> {
    let input = entry
        .as_object()
        .ok_or_else(|| "gossip entry must be an object".to_owned())?;
    let parsed: RawGossip<T> =
        serde_json::from_value(entry.clone()).map_err(|error| error.to_string())?;
    let known = serde_json::to_value(parsed.known).map_err(|error| error.to_string())?;
    let object = known
        .as_object()
        .ok_or_else(|| "gossip entry must be an object".to_owned())?;
    if input
        .keys()
        .any(|key| !object.contains_key(key) && !parsed.unknown.contains_key(key))
    {
        return Err("gossip entry contains unrepresentable fields".into());
    }
    Ok((known, parsed.unknown))
}

fn from_gossip(
    wire: Value,
    mut unknown: BTreeMap<String, Value>,
    envelope: Envelope,
    request_id: RequestId,
    parties: &[&str],
    time: &str,
    resolve_peer: &impl Fn(&str) -> Result<PeerKey, String>,
    parse_timestamp: &impl Fn(&str) -> Result<UnixMillis, String>,
) -> Result<Value, String> {
    let mut wire = wire
        .as_object()
        .cloned()
        .ok_or_else(|| "gossip entry must be an object".to_owned())?;
    let mut record = serde_json::to_value(envelope)
        .map_err(|error| error.to_string())?
        .as_object()
        .cloned()
        .ok_or_else(|| "invalid record envelope".to_owned())?;
    record.insert("request_id".into(), serde_json::json!(request_id));
    record.insert("ext".into(), serde_json::json!({}));
    for (wire_key, record_key) in [
        (format!("{time}At"), format!("{time}_at")),
        ("expiresAt".to_owned(), "expires_at".to_owned()),
    ] {
        let value = wire
            .remove(&wire_key)
            .and_then(|value| value.as_str().map(str::to_owned))
            .ok_or_else(|| format!("missing gossip timestamp: {wire_key}"))?;
        record.insert(record_key, serde_json::json!(parse_timestamp(&value)?));
    }
    if let Some(outcome) = wire.remove("outcome") {
        record.insert("outcome".into(), outcome);
    }
    for party in parties {
        let key = format!("{party}NodeId");
        let node = wire
            .remove(&key)
            .and_then(|value| value.as_str().map(str::to_owned))
            .ok_or_else(|| format!("missing gossip node: {key}"))?;
        record.insert(
            format!("{party}_node_id"),
            serde_json::to_value(resolve_peer(&node)?).map_err(|error| error.to_string())?,
        );
        if time == "resolved" && *party == "from" {
            continue;
        }
        for (wire_suffix, record_suffix) in [
            ("Username", "username"),
            ("Bio", "bio"),
            ("AvatarDataUrl", "avatar_data_url"),
            ("AccentColor", "accent_color"),
        ] {
            if let Some(value) = wire.remove(&format!("{party}{wire_suffix}")) {
                record.insert(format!("{party}_{record_suffix}"), value);
            }
        }
    }
    unknown.extend(wire);
    let extra = if unknown.is_empty() {
        serde_json::json!({})
    } else {
        serde_json::json!({(LEGACY_BAG): {"v": 1, "fields": unknown}})
    };
    record.insert("extra".into(), extra);
    Ok(Value::Object(record))
}

struct GossipParty {
    node_id: String,
    username: Option<String>,
    bio: Option<String>,
    avatar: Option<String>,
    accent: Option<i64>,
}

fn party_to_gossip(
    party: &PartyRef,
    allow_card: bool,
    node_id: &impl Fn(&PeerKey) -> Result<String, String>,
) -> Result<GossipParty, String> {
    let mut result = GossipParty {
        node_id: node_id(&party.key)?,
        username: None,
        bio: None,
        avatar: None,
        accent: None,
    };
    let Some(card) = &party.card else {
        return Ok(result);
    };
    if !allow_card {
        return Err("gossip cannot carry this profile card".into());
    }
    result.username = card.display_name.clone();
    result.bio = card.bio.clone();
    result.avatar = card.avatar.as_ref().map(|avatar| match avatar {
        Avatar::Blake3(hash) => format!("blake3:{hash}"),
        Avatar::DataUrl(value) => value.clone(),
    });
    for (namespace, value) in card.ext.namespaces() {
        let Some(presentation) = value.as_object() else {
            return Err("gossip cannot carry profile extensions".into());
        };
        if namespace != "presentation"
            || presentation.get("v").and_then(Value::as_u64) != Some(1)
            || presentation.keys().any(|key| key != "v" && key != "accent")
        {
            return Err("gossip cannot carry profile extensions".into());
        }
        let accent = presentation
            .get("accent")
            .filter(|value| !value.is_null())
            .ok_or_else(|| "gossip cannot carry empty presentation data".to_owned())?;
        result.accent = Some(
            accent
                .as_i64()
                .filter(|value| (-MAX_UNIX_MILLIS..=MAX_UNIX_MILLIS).contains(value))
                .ok_or_else(|| "invalid gossip accent".to_owned())?,
        );
    }
    if result.username.is_none()
        && result.bio.is_none()
        && result.avatar.is_none()
        && result.accent.is_none()
    {
        return Err("gossip cannot carry an empty profile card".into());
    }
    Ok(result)
}

fn validate_record(version: u32, ext_empty: bool, unknown_empty: bool) -> Result<(), String> {
    if version != 1 || !ext_empty || !unknown_empty {
        return Err("gossip cannot carry this record data".into());
    }
    Ok(())
}

fn legacy_fields(extra: &Extra) -> Result<Map<String, Value>, String> {
    if extra.iter().any(|(key, _)| key != LEGACY_BAG) {
        return Err("gossip cannot carry record extras".into());
    }
    let Some(value) = extra.get(LEGACY_BAG) else {
        return Ok(Map::new());
    };
    let bag = value
        .as_object()
        .ok_or_else(|| "invalid gossip legacy bag".to_owned())?;
    let fields = bag
        .get("fields")
        .and_then(Value::as_object)
        .ok_or_else(|| "invalid gossip legacy bag".to_owned())?;
    if bag.get("v").and_then(Value::as_u64) != Some(1)
        || bag.keys().any(|key| key != "v" && key != "fields")
        || fields.is_empty()
    {
        return Err("invalid gossip legacy bag".into());
    }
    Ok(fields.clone())
}

fn pack_gossip<T: DeserializeOwned + Serialize>(
    known: &T,
    unknown: Map<String, Value>,
) -> Result<Value, String> {
    let mut value = serde_json::to_value(known).map_err(|error| error.to_string())?;
    let fields = value
        .as_object_mut()
        .ok_or_else(|| "gossip entry must be an object".to_owned())?;
    for (key, field) in &unknown {
        if fields.contains_key(key) {
            return Err("gossip legacy field conflicts with wire".into());
        }
        fields.insert(key.clone(), field.clone());
    }
    let (_, parsed_unknown) = unpack_gossip::<T>(&value)?;
    if parsed_unknown.into_iter().collect::<Map<_, _>>() != unknown {
        return Err("gossip legacy field conflicts with wire".into());
    }
    Ok(value)
}

impl RelayedRequest {
    /// imports an unparsed gossip entry using caller-supplied record identity and mappings.
    /// typed protocol entries have already discarded unknown fields; pass original raw JSON.
    pub fn from_gossip(
        entry: &Value,
        envelope: Envelope,
        request_id: RequestId,
        resolve_peer: impl Fn(&str) -> Result<PeerKey, String>,
        parse_timestamp: impl Fn(&str) -> Result<UnixMillis, String>,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<Self, String> {
        let (known, unknown) = unpack_gossip::<GossipDigestPendingFriendRequest>(entry)?;
        let value = from_gossip(
            known,
            unknown,
            envelope,
            request_id,
            &["from", "to"],
            "requested",
            &resolve_peer,
            &parse_timestamp,
        )?;
        Self::from_value_with_policy(value, limits, registry)
    }

    /// returns raw gossip JSON, preserving legacy fields and rejecting unrepresentable data.
    pub fn to_gossip(
        &self,
        node_id: impl Fn(&PeerKey) -> Result<String, String>,
        format_timestamp: impl Fn(UnixMillis) -> Result<String, String>,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<Value, String> {
        self.to_value_with_policy(limits, registry)?;
        validate_record(
            self.envelope.v,
            self.ext.namespaces().next().is_none(),
            self.unknown_fields().is_empty(),
        )?;
        let unknown = legacy_fields(&self.extra)?;
        if self.message.is_some() || self.via.is_some() || self.vouched_by.is_some() {
            return Err("gossip cannot carry this record data".into());
        }
        let from = party_to_gossip(&self.from, true, &node_id)?;
        let to = party_to_gossip(&self.to, true, &node_id)?;
        let mut wire = GossipDigestPendingFriendRequest::new(
            from.node_id,
            from.username.unwrap_or_default(),
            to.node_id,
            format_timestamp(self.requested_at)?,
            format_timestamp(self.expires_at)?,
        );
        wire.from_bio = from.bio;
        wire.from_avatar_data_url = from.avatar;
        wire.from_accent_color = from.accent;
        wire.to_username = to.username;
        wire.to_bio = to.bio;
        wire.to_avatar_data_url = to.avatar;
        wire.to_accent_color = to.accent;
        pack_gossip(&wire, unknown)
    }
}

impl RelayedOutcome {
    /// imports an unparsed gossip entry using caller-supplied record identity and mappings.
    /// typed protocol entries have already discarded unknown fields; pass original raw JSON.
    pub fn from_gossip(
        entry: &Value,
        envelope: Envelope,
        request_id: RequestId,
        resolve_peer: impl Fn(&str) -> Result<PeerKey, String>,
        parse_timestamp: impl Fn(&str) -> Result<UnixMillis, String>,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<Self, String> {
        let (known, unknown) = unpack_gossip::<GossipDigestFriendRequestOutcome>(entry)?;
        let value = from_gossip(
            known,
            unknown,
            envelope,
            request_id,
            &["from", "resolver"],
            "resolved",
            &resolve_peer,
            &parse_timestamp,
        )?;
        Self::from_value_with_policy(value, limits, registry)
    }

    /// returns raw gossip JSON, preserving legacy fields and rejecting unrepresentable data.
    pub fn to_gossip(
        &self,
        node_id: impl Fn(&PeerKey) -> Result<String, String>,
        format_timestamp: impl Fn(UnixMillis) -> Result<String, String>,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<Value, String> {
        use crate::protocol::FriendRequestOutcomeKind;
        self.to_value_with_policy(limits, registry)?;
        validate_record(
            self.envelope.v,
            self.ext.namespaces().next().is_none(),
            self.unknown_fields().is_empty(),
        )?;
        let unknown = legacy_fields(&self.extra)?;
        let from = party_to_gossip(&self.from, false, &node_id)?;
        let resolver = party_to_gossip(&self.resolver, true, &node_id)?;
        let outcome = match self.outcome.as_str() {
            "accepted" => FriendRequestOutcomeKind::Accepted,
            "rejected" => FriendRequestOutcomeKind::Rejected,
            _ => return Err("gossip cannot carry this outcome".into()),
        };
        let mut wire = GossipDigestFriendRequestOutcome::new(
            from.node_id,
            resolver.node_id,
            outcome,
            format_timestamp(self.resolved_at)?,
            format_timestamp(self.expires_at)?,
        );
        wire.resolver_username = resolver.username;
        wire.resolver_bio = resolver.bio;
        wire.resolver_avatar_data_url = resolver.avatar;
        wire.resolver_accent_color = resolver.accent;
        pack_gossip(&wire, unknown)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::{format_description::well_known::Rfc3339, OffsetDateTime};

    fn resolve_peer(node: &str) -> Result<PeerKey, String> {
        let hex = match node {
            "node-alice" => "a",
            "node-bob" => "b",
            _ => return Err("unknown node".into()),
        };
        PeerKey::parse(&format!("ed25519-v1:{}", hex.repeat(64)))
            .map_err(|error| format!("{error:?}"))
    }

    fn node_id(key: &PeerKey) -> Result<String, String> {
        match key.canonical_text().map_err(|error| format!("{error:?}"))? {
            key if key == format!("ed25519-v1:{}", "a".repeat(64)) => Ok("node-alice".into()),
            key if key == format!("ed25519-v1:{}", "b".repeat(64)) => Ok("node-bob".into()),
            _ => Err("unknown peer".into()),
        }
    }

    fn parse_timestamp(value: &str) -> Result<UnixMillis, String> {
        let timestamp =
            OffsetDateTime::parse(value, &Rfc3339).map_err(|error| error.to_string())?;
        let nanos = timestamp.unix_timestamp_nanos();
        if nanos % 1_000_000 != 0 {
            return Err("timestamp has sub-millisecond precision".into());
        }
        let millis = i64::try_from(nanos / 1_000_000).map_err(|error| error.to_string())?;
        UnixMillis::new(millis).map_err(str::to_owned)
    }

    fn format_timestamp(value: UnixMillis) -> Result<String, String> {
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(value.get()) * 1_000_000)
            .map_err(|error| error.to_string())?
            .format(&Rfc3339)
            .map_err(|error| error.to_string())
    }

    #[test]
    fn frozen_gossip_entries_round_trip_through_social_records() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../../fixtures/protocol/relay/gossip-digest-relay.json"
        ))
        .unwrap();
        let request_wire = fixture["input"]["pendingFriendRequests"][0].clone();
        let outcome_wire = fixture["input"]["friendRequestOutcomes"][0].clone();
        let limits = RecordLimits::default();
        let registry = ExtRegistry::standard();
        let envelope = Envelope::new("relay-1", 1).unwrap();
        let request_id = RequestId::new("request-1").unwrap();
        let mut request = RelayedRequest::from_gossip(
            &request_wire,
            envelope.clone(),
            request_id.clone(),
            resolve_peer,
            parse_timestamp,
            limits,
            &registry,
        )
        .unwrap();
        assert_eq!(request.request_id, request_id);
        assert_eq!(
            request
                .from
                .card
                .as_ref()
                .unwrap()
                .ext
                .get_raw("presentation"),
            Some(&serde_json::json!({"v": 1, "accent": 16711680}))
        );
        assert_eq!(
            request
                .to_gossip(node_id, format_timestamp, limits, &registry)
                .unwrap(),
            request_wire
        );
        let outcome = RelayedOutcome::from_gossip(
            &outcome_wire,
            envelope,
            request_id,
            resolve_peer,
            parse_timestamp,
            limits,
            &registry,
        )
        .unwrap();
        assert_eq!(
            outcome
                .to_gossip(node_id, format_timestamp, limits, &registry)
                .unwrap(),
            outcome_wire
        );

        request
            .ext
            .set("loam", serde_json::json!({"v": 1, "kept": true}));
        assert!(request
            .to_gossip(node_id, format_timestamp, limits, &registry)
            .is_err());
        assert_eq!(
            request.to_value_with_policy(limits, &registry).unwrap()["ext"]["loam"]["kept"],
            true
        );
        request.ext.remove("loam");
        request
            .to
            .card
            .as_mut()
            .unwrap()
            .ext
            .set("presentation", serde_json::json!({"v": 1, "accent": null}));
        assert!(request
            .to_gossip(node_id, format_timestamp, limits, &registry)
            .is_err());
        request
            .to
            .card
            .as_mut()
            .unwrap()
            .ext
            .set("presentation", serde_json::json!({"v": 1, "accent": 255}));
        request
            .to
            .card
            .as_mut()
            .unwrap()
            .ext
            .set("future", serde_json::json!({"v": 1, "kept": true}));
        assert!(request
            .to_gossip(node_id, format_timestamp, limits, &registry)
            .is_err());
    }

    #[test]
    fn frozen_gossip_requires_resolvable_identity_and_timestamps() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../../fixtures/protocol/relay/gossip-digest-relay.json"
        ))
        .unwrap();
        let mut entry = fixture["input"]["pendingFriendRequests"][0].clone();
        entry["fromNodeId"] = serde_json::json!("unknown-node");
        assert!(RelayedRequest::from_gossip(
            &entry,
            Envelope::new("relay-1", 1).unwrap(),
            RequestId::new("request-1").unwrap(),
            resolve_peer,
            parse_timestamp,
            RecordLimits::default(),
            &ExtRegistry::standard(),
        )
        .is_err());
        entry["fromNodeId"] = serde_json::json!("node-alice");
        entry["requestedAt"] = serde_json::json!("");
        assert!(RelayedRequest::from_gossip(
            &entry,
            Envelope::new("relay-1", 1).unwrap(),
            RequestId::new("request-1").unwrap(),
            resolve_peer,
            parse_timestamp,
            RecordLimits::default(),
            &ExtRegistry::standard(),
        )
        .is_err());
    }

    #[test]
    fn unknown_gossip_fields_round_trip_in_bounded_legacy_bags() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../../fixtures/protocol/relay/gossip-digest-relay.json"
        ))
        .unwrap();
        let unknown: Value = serde_json::from_str(include_str!(
            "../../../../../fixtures/social/gossip-legacy-fields.json"
        ))
        .unwrap();
        let mut request_wire = fixture["input"]["pendingFriendRequests"][0].clone();
        request_wire
            .as_object_mut()
            .unwrap()
            .extend(unknown["request"].as_object().unwrap().clone());
        let limits = RecordLimits::default();
        let registry = ExtRegistry::standard();
        let mut request = RelayedRequest::from_gossip(
            &request_wire,
            Envelope::new("relay-1", 1).unwrap(),
            RequestId::new("request-1").unwrap(),
            resolve_peer,
            parse_timestamp,
            limits,
            &registry,
        )
        .unwrap();
        assert_eq!(
            request.extra.get(LEGACY_BAG).unwrap()["fields"],
            unknown["request"]
        );
        assert_eq!(
            request
                .to_gossip(node_id, format_timestamp, limits, &registry)
                .unwrap(),
            request_wire
        );
        let stored = request.to_value_with_policy(limits, &registry).unwrap();
        let restored = RelayedRequest::from_value_with_policy(stored, limits, &registry).unwrap();
        assert_eq!(
            restored
                .to_gossip(node_id, format_timestamp, limits, &registry)
                .unwrap(),
            request_wire
        );
        request.extra.insert(
            LEGACY_BAG,
            serde_json::json!({"v": 1, "fields": {"toUsername": "conflict"}}),
        );
        assert!(request
            .to_gossip(node_id, format_timestamp, limits, &registry)
            .is_err());

        let mut outcome_wire = fixture["input"]["friendRequestOutcomes"][0].clone();
        outcome_wire
            .as_object_mut()
            .unwrap()
            .extend(unknown["outcome"].as_object().unwrap().clone());
        let outcome = RelayedOutcome::from_gossip(
            &outcome_wire,
            Envelope::new("outcome-1", 1).unwrap(),
            RequestId::new("request-1").unwrap(),
            resolve_peer,
            parse_timestamp,
            limits,
            &registry,
        )
        .unwrap();
        assert_eq!(
            outcome
                .to_gossip(node_id, format_timestamp, limits, &registry)
                .unwrap(),
            outcome_wire
        );

        request_wire["future"] = serde_json::json!("x".repeat(1_000));
        assert!(RelayedRequest::from_gossip(
            &request_wire,
            Envelope::new("relay-1", 1).unwrap(),
            RequestId::new("request-1").unwrap(),
            resolve_peer,
            parse_timestamp,
            RecordLimits::new(100, 8),
            &registry,
        )
        .is_err());
    }
}
