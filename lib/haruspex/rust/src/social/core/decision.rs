//! pure, independently specified inputs to social decisions.
//!
//! these types do not implement a transition, claim protocol, or effect execution.

use std::collections::BTreeMap;

use serde::{de, Deserialize, Deserializer, Serialize, Serializer};

use crate::identity::PeerKey;
use crate::social::{FriendOutcome, RecordId, RequestId, UnixMillis, MAX_UNIX_MILLIS};

const REQUEST_INTRO_MAX_CHARS: usize = 1_000;

pub(crate) fn valid_request_intro(message: &str) -> bool {
    message.chars().take(REQUEST_INTRO_MAX_CHARS + 1).count() <= REQUEST_INTRO_MAX_CHARS
}

/// caller-supplied stable ids; individual map entries are checked when needed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "DecisionIdsWire")]
pub struct DecisionIds {
    #[serde(serialize_with = "nonempty_event_key")]
    pub event_key: String,
    pub values: BTreeMap<String, String>,
}

fn nonempty_event_key<S: Serializer>(value: &str, serializer: S) -> Result<S::Ok, S::Error> {
    if value.is_empty() {
        return Err(serde::ser::Error::custom("event_key must not be empty"));
    }
    serializer.serialize_str(value)
}

#[derive(Deserialize)]
struct DecisionIdsWire {
    event_key: String,
    values: BTreeMap<String, String>,
}

impl TryFrom<DecisionIdsWire> for DecisionIds {
    type Error = &'static str;

    fn try_from(value: DecisionIdsWire) -> Result<Self, Self::Error> {
        let result = Self {
            event_key: value.event_key,
            values: value.values,
        };
        result.validate()?;
        Ok(result)
    }
}

impl DecisionIds {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.event_key.is_empty() {
            return Err("event_key must not be empty");
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecisionClaim {
    pub id: RecordId,
    pub target: String,
    pub decision: String,
    pub decided_at: UnixMillis,
}

/// the lock target of one (event kind, peer, request) triple; mirrors the ts `lockTargetFor`.
pub fn lock_target_for(
    peer: &PeerKey,
    request_id: &str,
    event_kind: &str,
) -> Result<String, &'static str> {
    use sha2::{Digest, Sha256};
    let peer = peer
        .canonical_text()
        .map_err(|_| "invalid lock-target peer")?;
    if request_id.is_empty() || event_kind.is_empty() {
        return Err("a lock target needs a request id and an event kind");
    }
    let canonical = crate::record::canonical_json(&serde_json::json!({
        "peer": peer,
        "request_id": request_id,
        "event_kind": event_kind,
    }))
    .map_err(|_| "invalid lock target")?;
    Ok(format!(
        "social/request/{}",
        hex::encode(Sha256::digest(canonical.as_bytes()))
    ))
}

/// the key under which a host supplies the stable claim id for one lock target.
pub fn claim_id_lookup_key(event_key: &str, event_kind: &str, target: &str) -> String {
    format!("claim:{event_key}:{event_kind}:{target}")
}

/// the stable claim id a host supplies for a lock target: a resend of the same request hits
/// the same claim, so it is deduplicated. mirrors the ts `claimIdForTarget`.
pub fn claim_id_for_target(target: &str) -> String {
    format!("claim/{target}")
}

/// the decision ids a host supplies for one request event: the stable claim id, the request
/// id and, when the decision may create a friend edge, the edge id. mirrors the ts `decisionIds`.
pub fn decision_ids_for(
    event_key: &str,
    event_kind: &str,
    peer: &PeerKey,
    request_id: &str,
    edge_id: Option<&str>,
) -> Result<DecisionIds, &'static str> {
    let target = lock_target_for(peer, request_id, event_kind)?;
    let mut values = BTreeMap::new();
    values.insert(
        claim_id_lookup_key(event_key, event_kind, &target),
        claim_id_for_target(&target),
    );
    values.insert(request_id_lookup_key(event_key), request_id.to_owned());
    if let Some(edge_id) = edge_id {
        let peer = peer.canonical_text().map_err(|_| "invalid peer")?;
        values.insert(
            record_id_lookup_key(event_key, "friend_edge", &peer),
            edge_id.to_owned(),
        );
    }
    let ids = DecisionIds {
        event_key: event_key.to_owned(),
        values,
    };
    ids.validate()?;
    Ok(ids)
}

/// the key under which a host supplies the id of the outbound request a send creates.
pub fn request_id_lookup_key(event_key: &str) -> String {
    format!("request:{event_key}")
}

/// the key under which a host supplies the id of a record a claimless local decision may create.
pub fn record_id_lookup_key(event_key: &str, record_kind: &str, peer: &str) -> String {
    format!("record:{event_key}:{record_kind}:{peer}")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RateWindow {
    pub peer: PeerKey,
    pub attempts: Vec<UnixMillis>,
}

impl RateWindow {
    pub fn validate(&self) -> Result<(), &'static str> {
        self.peer
            .canonical_text()
            .map(|_| ())
            .map_err(|_| "invalid peer key")
    }
}

/// informational request source; unknown values must not relax a gate.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum RequestSource {
    Direct,
    Relayed,
    Gossip,
    Unknown(String),
}

impl RequestSource {
    pub fn parse(value: &str) -> Self {
        match value {
            "direct" => Self::Direct,
            "relayed" => Self::Relayed,
            "gossip" => Self::Gossip,
            _ => Self::Unknown(value.to_owned()),
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            Self::Direct => "direct",
            Self::Relayed => "relayed",
            Self::Gossip => "gossip",
            Self::Unknown(value) => value,
        }
    }
}

impl Serialize for RequestSource {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if Self::parse(self.as_str()) != *self {
            return Err(serde::ser::Error::custom(
                "unknown source matches a known value",
            ));
        }
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for RequestSource {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(Self::parse(&String::deserialize(deserializer)?))
    }
}

pub(in crate::social) fn safe_accent<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<i64>, D::Error> {
    struct SafeInteger;
    impl<'de> de::Visitor<'de> for SafeInteger {
        type Value = i64;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a signed safe integer")
        }
        fn visit_i64<E: de::Error>(self, value: i64) -> Result<i64, E> {
            if (-MAX_UNIX_MILLIS..=MAX_UNIX_MILLIS).contains(&value) {
                Ok(value)
            } else {
                Err(E::custom("accent must be a signed safe integer"))
            }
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
                Err(E::custom("accent must be a signed safe integer"))
            }
        }
    }
    struct OptionalSafeInteger;
    impl<'de> de::Visitor<'de> for OptionalSafeInteger {
        type Value = Option<i64>;
        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("null or a signed safe integer")
        }
        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_some<D: Deserializer<'de>>(
            self,
            deserializer: D,
        ) -> Result<Self::Value, D::Error> {
            deserializer.deserialize_any(SafeInteger).map(Some)
        }
    }
    deserializer.deserialize_option(OptionalSafeInteger)
}

pub(in crate::social) fn serialize_accent<S: Serializer>(
    value: &Option<i64>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    if value.is_some_and(|value| !(-MAX_UNIX_MILLIS..=MAX_UNIX_MILLIS).contains(&value)) {
        return Err(serde::ser::Error::custom(
            "accent must be a signed safe integer",
        ));
    }
    value.serialize(serializer)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Introduction {
    pub name: String,
    #[serde(default)]
    pub bio: Option<String>,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(
        default,
        deserialize_with = "safe_accent",
        serialize_with = "serialize_accent"
    )]
    pub accent: Option<i64>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub via: Option<String>,
    #[serde(default)]
    pub vouched_by: Option<Vec<PeerKey>>,
}

impl Introduction {
    /// validates values that can be constructed without deserialization.
    pub fn validate(&self) -> Result<(), &'static str> {
        if self
            .message
            .as_deref()
            .is_some_and(|message| !valid_request_intro(message))
        {
            return Err("request introduction exceeds 1,000 characters");
        }
        if self
            .accent
            .is_some_and(|value| !(-MAX_UNIX_MILLIS..=MAX_UNIX_MILLIS).contains(&value))
        {
            return Err("accent must be a signed safe integer");
        }
        if self
            .vouched_by
            .as_ref()
            .is_some_and(|keys| keys.iter().any(|key| key.canonical_text().is_err()))
        {
            return Err("invalid vouched_by peer key");
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IncomingFriendRequest {
    pub request_id: RequestId,
    pub from: PeerKey,
    pub introduction: Introduction,
    #[serde(default)]
    pub sent_at: Option<UnixMillis>,
    #[serde(default)]
    pub expires_at: Option<UnixMillis>,
    #[serde(default)]
    pub relayed_by: Option<PeerKey>,
    pub source: RequestSource,
}

impl IncomingFriendRequest {
    pub fn validate(&self) -> Result<(), &'static str> {
        self.from
            .canonical_text()
            .map_err(|_| "invalid from peer key")?;
        if let Some(peer) = &self.relayed_by {
            peer.canonical_text()
                .map_err(|_| "invalid relayed_by peer key")?;
        }
        self.introduction.validate()
    }
}

/// the card a resolver sent with a direct outcome.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FriendOutcomeProfile {
    pub name: String,
    #[serde(default)]
    pub bio: Option<String>,
    #[serde(
        default,
        deserialize_with = "safe_accent",
        serialize_with = "serialize_accent"
    )]
    pub accent: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FriendRequestOutcomeEvent {
    pub request_id: RequestId,
    pub from: PeerKey,
    pub resolved_by: PeerKey,
    pub outcome: FriendOutcome,
    pub resolved_at: UnixMillis,
    #[serde(default)]
    pub request_deadline: Option<UnixMillis>,
    /// relayed outcomes never carry one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<FriendOutcomeProfile>,
}

impl FriendRequestOutcomeEvent {
    pub fn validate(&self) -> Result<(), &'static str> {
        self.from
            .canonical_text()
            .map_err(|_| "invalid from peer key")?;
        self.resolved_by
            .canonical_text()
            .map_err(|_| "invalid resolved_by peer key")?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum SocialRecordKind {
    FriendEdge,
    PendingRequest,
    OutboundRequest,
    RelayedRequest,
    RelayedOutcome,
    RelayQueueItem,
    SocialPolicy,
    AppGrant,
    Unknown(String),
}

impl SocialRecordKind {
    pub fn parse(value: &str) -> Self {
        match value {
            "friend_edge" => Self::FriendEdge,
            "pending_request" => Self::PendingRequest,
            "outbound_request" => Self::OutboundRequest,
            "relayed_request" => Self::RelayedRequest,
            "relayed_outcome" => Self::RelayedOutcome,
            "relay_queue_item" => Self::RelayQueueItem,
            "social_policy" => Self::SocialPolicy,
            "app_grant" => Self::AppGrant,
            _ => Self::Unknown(value.to_owned()),
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            Self::FriendEdge => "friend_edge",
            Self::PendingRequest => "pending_request",
            Self::OutboundRequest => "outbound_request",
            Self::RelayedRequest => "relayed_request",
            Self::RelayedOutcome => "relayed_outcome",
            Self::RelayQueueItem => "relay_queue_item",
            Self::SocialPolicy => "social_policy",
            Self::AppGrant => "app_grant",
            Self::Unknown(value) => value,
        }
    }
}

impl Serialize for SocialRecordKind {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if Self::parse(self.as_str()) != *self {
            return Err(serde::ser::Error::custom(
                "unknown kind matches a known value",
            ));
        }
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for SocialRecordKind {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(Self::parse(&String::deserialize(deserializer)?))
    }
}
