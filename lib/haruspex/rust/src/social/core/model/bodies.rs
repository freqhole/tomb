use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use zod_gen::{zod_array, zod_object, zod_string, ZodSchema};

use crate::{
    identity::PeerKey,
    record::{Enveloped, Ext, ExtRegistry, Extra, RecordBody, RecordLimits},
};

use super::super::super::{RequestId, UnixMillis, MAX_UNIX_MILLIS};
use super::{legacy::normalize_parties, FriendOutcome, FriendRequestStatus, PartyRef};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct PendingRequestBody {
    pub request_id: RequestId,
    pub from: PartyRef,
    pub received_at: UnixMillis,
    pub status: FriendRequestStatus,
    #[serde(default)]
    pub relayed_by: Option<PeerKey>,
    #[serde(default)]
    pub expires_at: Option<UnixMillis>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub via: Option<String>,
    #[serde(default)]
    pub vouched_by: Option<Vec<PeerKey>>,
    #[serde(default, flatten)]
    unknown_fields: Extra,
}

impl PendingRequestBody {
    pub fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }
}

impl RecordBody for PendingRequestBody {
    const KIND: &'static str = "social.pending_request";
    const V: u32 = 1;

    fn validate(&self) -> Result<(), String> {
        self.validate_with_limits(RecordLimits::default())
    }

    fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
        self.validate_with_policy(limits, &ExtRegistry::standard())
    }

    fn validate_with_policy(
        &self,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<(), String> {
        self.from.validate_with_policy(limits, registry)?;
        validate_time(self.received_at)?;
        validate_optional_time(self.expires_at)?;
        validate_optional_peer(self.relayed_by.as_ref())?;
        validate_peers(self.vouched_by.as_deref())?;
        validate_extra(&self.unknown_fields, limits)
    }

    fn from_value_with_limits(value: Value, limits: RecordLimits) -> Result<Self, String> {
        let (mut body, unknown_fields) = parse_body::<Self>(
            value.clone(),
            &[
                "request_id",
                "from",
                "received_at",
                "status",
                "relayed_by",
                "expires_at",
                "message",
                "via",
                "vouched_by",
            ],
            limits,
        )?;
        body.unknown_fields = unknown_fields;
        restore_profile_ext(&value, "from", &mut body.from, limits);
        Ok(body)
    }

    fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }

    fn normalize_legacy_fields(value: &mut Value) {
        normalize_parties(value, &["from"]);
    }

    fn index(&self) -> Vec<(String, String)> {
        peer_index([&self.from])
    }
}

impl ZodSchema for PendingRequestBody {
    fn zod_schema() -> String {
        let optional_peer = format!("{}.nullish()", PeerKey::zod_schema());
        let optional_time = format!("{}.nullish()", UnixMillis::zod_schema());
        let optional_string = format!("{}.nullish()", zod_string());
        let optional_peers = format!("{}.nullish()", zod_array(&PeerKey::zod_schema()));
        zod_object(&[
            ("request_id", &RequestId::zod_schema()),
            ("from", &PartyRef::zod_schema()),
            ("received_at", &UnixMillis::zod_schema()),
            ("status", &FriendRequestStatus::zod_schema()),
            ("relayed_by", &optional_peer),
            ("expires_at", &optional_time),
            ("message", &optional_string),
            ("via", &optional_string),
            ("vouched_by", &optional_peers),
        ])
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct OutboundRequestBody {
    pub to: PartyRef,
    pub sent_at: UnixMillis,
    #[serde(default)]
    pub expires_at: Option<UnixMillis>,
    pub status: FriendRequestStatus,
    #[serde(default, flatten)]
    unknown_fields: Extra,
}

impl OutboundRequestBody {
    pub fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }

    pub fn new(
        to: impl Into<PartyRef>,
        sent_at: UnixMillis,
        expires_at: Option<UnixMillis>,
        status: FriendRequestStatus,
    ) -> Self {
        Self {
            to: to.into(),
            sent_at,
            expires_at,
            status,
            unknown_fields: Extra::new(),
        }
    }
}

impl RecordBody for OutboundRequestBody {
    const KIND: &'static str = "social.outbound_request";
    const V: u32 = 1;

    fn validate(&self) -> Result<(), String> {
        self.validate_with_limits(RecordLimits::default())
    }

    fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
        self.validate_with_policy(limits, &ExtRegistry::standard())
    }

    fn validate_with_policy(
        &self,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<(), String> {
        self.to.validate_with_policy(limits, registry)?;
        validate_time(self.sent_at)?;
        validate_optional_time(self.expires_at)?;
        validate_extra(&self.unknown_fields, limits)
    }

    fn from_value_with_limits(value: Value, limits: RecordLimits) -> Result<Self, String> {
        let (mut body, unknown_fields) = parse_body::<Self>(
            value.clone(),
            &["to", "sent_at", "expires_at", "status"],
            limits,
        )?;
        body.unknown_fields = unknown_fields;
        restore_profile_ext(&value, "to", &mut body.to, limits);
        Ok(body)
    }

    fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }

    fn normalize_legacy_fields(value: &mut Value) {
        normalize_parties(value, &["to"]);
    }

    fn index(&self) -> Vec<(String, String)> {
        peer_index([&self.to])
    }
}

impl ZodSchema for OutboundRequestBody {
    fn zod_schema() -> String {
        let optional_time = format!("{}.nullish()", UnixMillis::zod_schema());
        zod_object(&[
            ("to", &PartyRef::zod_schema()),
            ("sent_at", &UnixMillis::zod_schema()),
            ("expires_at", &optional_time),
            ("status", &FriendRequestStatus::zod_schema()),
        ])
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct RelayedRequestBody {
    pub request_id: RequestId,
    pub from: PartyRef,
    pub to: PartyRef,
    pub requested_at: UnixMillis,
    pub expires_at: UnixMillis,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub via: Option<String>,
    #[serde(default)]
    pub vouched_by: Option<Vec<PeerKey>>,
    #[serde(default, flatten)]
    unknown_fields: Extra,
}

impl RelayedRequestBody {
    pub fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }
}

impl RecordBody for RelayedRequestBody {
    const KIND: &'static str = "social.relayed_request";
    const V: u32 = 1;

    fn validate(&self) -> Result<(), String> {
        self.validate_with_limits(RecordLimits::default())
    }

    fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
        self.validate_with_policy(limits, &ExtRegistry::standard())
    }

    fn validate_with_policy(
        &self,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<(), String> {
        self.from.validate_with_policy(limits, registry)?;
        self.to.validate_with_policy(limits, registry)?;
        validate_time(self.requested_at)?;
        validate_time(self.expires_at)?;
        validate_peers(self.vouched_by.as_deref())?;
        validate_extra(&self.unknown_fields, limits)
    }

    fn from_value_with_limits(value: Value, limits: RecordLimits) -> Result<Self, String> {
        let (mut body, unknown_fields) = parse_body::<Self>(
            value.clone(),
            &[
                "request_id",
                "from",
                "to",
                "requested_at",
                "expires_at",
                "message",
                "via",
                "vouched_by",
            ],
            limits,
        )?;
        body.unknown_fields = unknown_fields;
        restore_profile_ext(&value, "from", &mut body.from, limits);
        restore_profile_ext(&value, "to", &mut body.to, limits);
        Ok(body)
    }

    fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }

    fn normalize_legacy_fields(value: &mut Value) {
        normalize_parties(value, &["from", "to"]);
    }

    fn index(&self) -> Vec<(String, String)> {
        peer_index([&self.from, &self.to])
    }
}

impl ZodSchema for RelayedRequestBody {
    fn zod_schema() -> String {
        let optional_string = format!("{}.nullish()", zod_string());
        let optional_peers = format!("{}.nullish()", zod_array(&PeerKey::zod_schema()));
        zod_object(&[
            ("request_id", &RequestId::zod_schema()),
            ("from", &PartyRef::zod_schema()),
            ("to", &PartyRef::zod_schema()),
            ("requested_at", &UnixMillis::zod_schema()),
            ("expires_at", &UnixMillis::zod_schema()),
            ("message", &optional_string),
            ("via", &optional_string),
            ("vouched_by", &optional_peers),
        ])
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct RelayedOutcomeBody {
    pub request_id: RequestId,
    pub from: PartyRef,
    pub resolver: PartyRef,
    pub outcome: FriendOutcome,
    pub resolved_at: UnixMillis,
    pub expires_at: UnixMillis,
    #[serde(default, flatten)]
    unknown_fields: Extra,
}

impl RelayedOutcomeBody {
    pub fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }
}

impl RecordBody for RelayedOutcomeBody {
    const KIND: &'static str = "social.relayed_outcome";
    const V: u32 = 1;

    fn validate(&self) -> Result<(), String> {
        self.validate_with_limits(RecordLimits::default())
    }

    fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
        self.validate_with_policy(limits, &ExtRegistry::standard())
    }

    fn validate_with_policy(
        &self,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<(), String> {
        self.from.validate_with_policy(limits, registry)?;
        self.resolver.validate_with_policy(limits, registry)?;
        validate_time(self.resolved_at)?;
        validate_time(self.expires_at)?;
        validate_extra(&self.unknown_fields, limits)
    }

    fn from_value_with_limits(value: Value, limits: RecordLimits) -> Result<Self, String> {
        let (mut body, unknown_fields) = parse_body::<Self>(
            value.clone(),
            &[
                "request_id",
                "from",
                "resolver",
                "outcome",
                "resolved_at",
                "expires_at",
            ],
            limits,
        )?;
        body.unknown_fields = unknown_fields;
        restore_profile_ext(&value, "from", &mut body.from, limits);
        restore_profile_ext(&value, "resolver", &mut body.resolver, limits);
        Ok(body)
    }

    fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }

    fn normalize_legacy_fields(value: &mut Value) {
        normalize_parties(value, &["from", "resolver"]);
    }

    fn index(&self) -> Vec<(String, String)> {
        peer_index([&self.from, &self.resolver])
    }
}

impl ZodSchema for RelayedOutcomeBody {
    fn zod_schema() -> String {
        zod_object(&[
            ("request_id", &RequestId::zod_schema()),
            ("from", &PartyRef::zod_schema()),
            ("resolver", &PartyRef::zod_schema()),
            ("outcome", &FriendOutcome::zod_schema()),
            ("resolved_at", &UnixMillis::zod_schema()),
            ("expires_at", &UnixMillis::zod_schema()),
        ])
    }
}

pub type PendingRequest = Enveloped<PendingRequestBody>;
pub type OutboundRequest = Enveloped<OutboundRequestBody>;
pub type RelayedRequest = Enveloped<RelayedRequestBody>;
pub type RelayedOutcome = Enveloped<RelayedOutcomeBody>;

fn peer_index<'a>(parties: impl IntoIterator<Item = &'a PartyRef>) -> Vec<(String, String)> {
    parties
        .into_iter()
        .filter_map(|party| {
            party
                .key
                .canonical_text()
                .ok()
                .map(|peer| ("peer".to_owned(), peer))
        })
        .collect()
}

fn validate_time(value: UnixMillis) -> Result<(), String> {
    if value.get() < 0 || value.get() > MAX_UNIX_MILLIS {
        return Err("timestamp must be a nonnegative safe integer".into());
    }
    Ok(())
}

fn validate_optional_time(value: Option<UnixMillis>) -> Result<(), String> {
    if let Some(value) = value {
        validate_time(value)?;
    }
    Ok(())
}

fn validate_optional_peer(value: Option<&PeerKey>) -> Result<(), String> {
    if value.is_some_and(|peer| peer.canonical_text().is_err()) {
        return Err("invalid peer key".into());
    }
    Ok(())
}

fn validate_peers(values: Option<&[PeerKey]>) -> Result<(), String> {
    if values.is_some_and(|peers| peers.iter().any(|peer| peer.canonical_text().is_err())) {
        return Err("invalid peer key".into());
    }
    Ok(())
}

fn validate_extra(extra: &Extra, limits: RecordLimits) -> Result<(), String> {
    if extra.is_valid_with_limits(limits) {
        Ok(())
    } else {
        Err("unknown record fields exceed record limits".into())
    }
}

fn parse_body<B: DeserializeOwned>(
    value: Value,
    known_fields: &[&str],
    limits: RecordLimits,
) -> Result<(B, Extra), String> {
    let mut fields = value
        .as_object()
        .cloned()
        .ok_or_else(|| "record body must be an object".to_owned())?;
    let unknown = fields
        .iter()
        .filter(|(key, _)| !known_fields.contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    fields.retain(|key, _| known_fields.contains(&key.as_str()));
    let body = serde_json::from_value(Value::Object(fields)).map_err(|error| error.to_string())?;
    let unknown = Extra::from_value_with_limits(Value::Object(unknown), limits);
    Ok((body, unknown))
}

fn restore_profile_ext(
    value: &Value,
    party_name: &str,
    party: &mut PartyRef,
    limits: RecordLimits,
) {
    let Some(card) = party.card.as_mut() else {
        return;
    };
    let ext = value
        .get(party_name)
        .and_then(|party| party.get("card"))
        .and_then(|card| card.get("ext"))
        .cloned()
        .unwrap_or_else(|| Value::Object(Default::default()));
    card.ext = Ext::from_value_with_limits(ext, limits);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::test_extension::TEST_EXTENSION;

    #[test]
    fn shipped_flat_record_fixtures_migrate_once_to_party_refs_and_presentation() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/record/social-records.json"
        ))
        .unwrap();
        let pending: PendingRequest = serde_json::from_value(fixture["pending"].clone()).unwrap();
        assert_eq!(
            pending.from.card.as_ref().unwrap().display_name.as_deref(),
            Some("a")
        );
        let presentation: Value = pending
            .from
            .card
            .as_ref()
            .unwrap()
            .ext
            .get_raw("presentation")
            .cloned()
            .unwrap();
        assert_eq!(presentation["v"], 1);
        assert!(
            serde_json::to_value(pending).unwrap()["from"]["card"]["ext"]["presentation"]["accent"]
                .is_null()
        );
        let outbound: OutboundRequest =
            serde_json::from_value(fixture["outbound"].clone()).unwrap();
        let relayed: RelayedRequest =
            serde_json::from_value(fixture["relayed_request"].clone()).unwrap();
        let outcome: RelayedOutcome =
            serde_json::from_value(fixture["relayed_outcome"].clone()).unwrap();
        assert_eq!(
            outbound.to.card.as_ref().unwrap().display_name.as_deref(),
            Some("b")
        );
        assert_eq!(
            serde_json::to_value(relayed).unwrap()["from"]["card"]["ext"]["presentation"]["accent"],
            -1
        );
        assert_eq!(
            outcome
                .resolver
                .card
                .as_ref()
                .unwrap()
                .display_name
                .as_deref(),
            Some("b")
        );
        assert!(
            serde_json::to_value(outcome).unwrap()["resolver"]["card"]["ext"]["presentation"]
                ["accent"]
                .is_null()
        );
    }

    #[test]
    fn canonical_party_fixtures_round_trip_in_both_record_directions() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/social/party-records.json"
        ))
        .unwrap();
        let mut pending_wire = fixture["pending"].clone();
        pending_wire["ext"]["loam"] = serde_json::json!({"v": 1, "opaque": {"keep": true}});
        let pending: PendingRequest = serde_json::from_value(pending_wire.clone()).unwrap();
        let outbound: OutboundRequest =
            serde_json::from_value(fixture["outbound"].clone()).unwrap();
        let relayed: RelayedRequest =
            serde_json::from_value(fixture["relayed_request"].clone()).unwrap();
        let outcome: RelayedOutcome =
            serde_json::from_value(fixture["relayed_outcome"].clone()).unwrap();
        assert_eq!(serde_json::to_value(pending).unwrap(), pending_wire);
        assert_eq!(serde_json::to_value(outbound).unwrap(), fixture["outbound"]);
        assert_eq!(
            serde_json::to_value(relayed).unwrap(),
            fixture["relayed_request"]
        );
        assert_eq!(
            serde_json::to_value(outcome).unwrap(),
            fixture["relayed_outcome"]
        );
    }

    #[test]
    fn canonical_party_fields_take_precedence_over_shipped_flat_fields() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/social/party-records.json"
        ))
        .unwrap();
        let mut value = fixture["pending"].clone();
        let canonical_key =
            "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        value["from"]["key"] = Value::String(canonical_key.to_owned());
        value["from_node_id"] = Value::String(
            "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                .to_owned(),
        );
        value["from_username"] = Value::String("legacy".to_owned());

        let record: PendingRequest = serde_json::from_value(value).unwrap();
        assert_eq!(record.from.key.canonical_text().unwrap(), canonical_key);
        assert_eq!(
            record.from.card.as_ref().unwrap().display_name.as_deref(),
            Some("alice")
        );
        assert!(serde_json::to_value(record)
            .unwrap()
            .get("from_username")
            .is_none());
    }

    #[test]
    fn flat_unknown_body_fields_round_trip_and_are_bounded() {
        let mut value = serde_json::json!({
            "id": "request-1", "rev": 0, "updated_at": 1, "deleted_at": null, "v": 1,
            "ext": {}, "extra": {}, "from": {"key": "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "card": null},
            "request_id": "request-1", "received_at": 1, "status": "future-status",
            "future": {"kept": true}
        });
        let record: PendingRequest = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(
            record.unknown_fields().get("future"),
            Some(&serde_json::json!({"kept": true}))
        );
        assert_eq!(
            serde_json::to_value(&record).unwrap()["future"],
            value["future"]
        );
        value["future"] = serde_json::json!("x".repeat(70_000));
        assert!(serde_json::from_value::<PendingRequest>(value).is_err());
    }

    #[test]
    fn custom_record_limits_cover_body_and_profile_extension_bags() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/social/party-records.json"
        ))
        .unwrap();
        let mut value = fixture["pending"].clone();
        value["future_body"] = serde_json::json!("x".repeat(65_527));
        value["from"]["card"]["ext"] = serde_json::json!({"future": {"pad": "x".repeat(65_527)}});
        assert!(serde_json::from_value::<PendingRequest>(value.clone()).is_err());

        let record = Enveloped::<PendingRequestBody>::from_value_with_limits(
            value,
            RecordLimits::new(70_000, 8),
        )
        .unwrap();
        assert!(record.unknown_fields().get("future_body").is_some());
        assert!(record
            .from
            .card
            .as_ref()
            .unwrap()
            .ext
            .get_raw("future")
            .is_some());
    }

    #[test]
    fn custom_registry_is_used_for_record_and_profile_parsing_and_encoding() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/social/party-records.json"
        ))
        .unwrap();
        let limits = RecordLimits::default();
        let mut registry = ExtRegistry::standard();
        registry.register(&TEST_EXTENSION).unwrap();
        let mut value = fixture["pending"].clone();
        value["ext"]["test-extension"] = serde_json::json!({"v": 1, "label": "record"});
        value["ext"]["unknown"] = serde_json::json!({"anything": true});
        value["from"]["card"]["ext"]["test-extension"] =
            serde_json::json!({"v": 1, "label": "profile"});
        let mut record =
            PendingRequest::from_value_with_policy(value.clone(), limits, &registry).unwrap();
        assert_eq!(
            record.to_value_with_policy(limits, &registry).unwrap(),
            value
        );
        assert!(record.validate_with_policy(limits, &registry).is_ok());

        record
            .ext
            .set("test-extension", serde_json::json!({"v": 1, "label": 3}));
        assert!(record.to_value_with_policy(limits, &registry).is_err());
        assert!(record
            .to_value_with_policy(limits, &ExtRegistry::standard())
            .is_ok());
        value["ext"]["test-extension"]["label"] = serde_json::json!(3);
        assert!(PendingRequest::from_value_with_policy(value.clone(), limits, &registry).is_err());
        assert!(PendingRequest::from_value_with_limits(value.clone(), limits).is_ok());
        value["ext"]["test-extension"] = serde_json::json!({"v": 2, "future": true});
        value["from"]["card"]["ext"]["test-extension"]["label"] = serde_json::json!(3);
        assert!(PendingRequest::from_value_with_policy(value.clone(), limits, &registry).is_err());
        value["from"]["card"]["ext"]["test-extension"] =
            serde_json::json!({"v": 2, "future": true});
        let future =
            PendingRequest::from_value_with_policy(value.clone(), limits, &registry).unwrap();
        assert_eq!(
            future.to_value_with_policy(limits, &registry).unwrap(),
            value
        );

        let mut outbound = fixture["outbound"].clone();
        outbound["ext"]["test-extension"] = serde_json::json!({"v": 1, "label": "wrong kind"});
        assert!(OutboundRequest::from_value_with_policy(outbound, limits, &registry).is_err());
    }

    #[test]
    fn explicit_policy_controls_limits_and_does_not_fall_back_to_standard_serialization() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/social/party-records.json"
        ))
        .unwrap();
        let mut value = fixture["pending"].clone();
        value["from"]["card"]["ext"]["presentation"] =
            serde_json::json!({"v": 1, "accent": "application-defined"});
        value["ext"]["unknown"] = serde_json::json!({"deep": {"value": true}});
        let registry = ExtRegistry::new();
        let limits = RecordLimits::new(1_000, 4);
        let record =
            PendingRequest::from_value_with_policy(value.clone(), limits, &registry).unwrap();
        assert_eq!(
            record.to_value_with_policy(limits, &registry).unwrap(),
            value
        );
        assert!(serde_json::to_value(&record).is_err());
        assert!(PendingRequest::from_value_with_policy(
            value.clone(),
            limits,
            &ExtRegistry::standard()
        )
        .is_err());
        assert!(PendingRequest::from_value_with_policy(
            value.clone(),
            RecordLimits::new(1_000, 2),
            &registry
        )
        .is_err());
        assert!(record
            .to_value_with_policy(RecordLimits::new(1_000, 2), &registry)
            .is_err());
        assert!(
            PendingRequest::from_value_with_policy(value, RecordLimits::new(4, 8), &registry)
                .is_err()
        );
    }

    #[test]
    fn custom_registry_reaches_every_party_in_all_social_body_kinds() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/social/party-records.json"
        ))
        .unwrap();
        let mut registry = ExtRegistry::standard();
        registry.register(&TEST_EXTENSION).unwrap();
        let limits = RecordLimits::default();
        macro_rules! check_party {
            ($body:ty, $record:literal, $party:literal) => {{
                let mut value = fixture[$record].clone();
                value[$party]["card"] =
                    serde_json::json!({"ext": {"test-extension": {"v": 1, "label": "ok"}}});
                assert!(Enveloped::<$body>::from_value_with_policy(value.clone(), limits, &registry)
                    .is_ok());
                value[$party]["card"]["ext"]["test-extension"]["label"] = serde_json::json!(3);
                assert!(Enveloped::<$body>::from_value_with_policy(value, limits, &registry).is_err());
            }};
        }
        check_party!(PendingRequestBody, "pending", "from");
        check_party!(OutboundRequestBody, "outbound", "to");
        check_party!(RelayedRequestBody, "relayed_request", "from");
        check_party!(RelayedRequestBody, "relayed_request", "to");
        check_party!(RelayedOutcomeBody, "relayed_outcome", "from");
        check_party!(RelayedOutcomeBody, "relayed_outcome", "resolver");
    }

    #[test]
    fn custom_limits_include_exact_byte_and_depth_boundaries() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/social/party-records.json"
        ))
        .unwrap();
        let mut value = fixture["pending"].clone();
        value["from"]["card"]["ext"] = serde_json::json!({});
        value["ext"] = serde_json::json!({"unknown": {"deep": {"value": true}}});
        let bytes = serde_json::to_vec(&value["ext"]).unwrap().len();
        let registry = ExtRegistry::standard();
        let limits = RecordLimits::new(bytes, 3);
        let record =
            PendingRequest::from_value_with_policy(value.clone(), limits, &registry).unwrap();
        assert_eq!(
            record.to_value_with_policy(limits, &registry).unwrap(),
            value
        );
        assert!(record
            .to_value_with_policy(RecordLimits::new(bytes - 1, 3), &registry)
            .is_err());
        assert!(record
            .to_value_with_policy(RecordLimits::new(bytes, 2), &registry)
            .is_err());
    }
}
