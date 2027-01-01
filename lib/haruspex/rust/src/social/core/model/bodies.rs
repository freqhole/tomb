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
mod tests;
