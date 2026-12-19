//! deterministic social policy defaults, validation, and app-bound projection.
//!
//! this module is pure: it does not read storage, the clock, or app state.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use serde_json::Value;

use crate::record::{Envelope, Ext, Extra, MAX_EXTRA_BYTES, MAX_EXTRA_DEPTH};

use super::profile::{
    ProfileAudience, ProfileAudienceFacts, ProfileField, ProfilePolicy, default_profile_policy,
    evaluate_profile_disclosure,
};
use super::{AcceptAction, AcceptCondition, AcceptRule, MAX_ACCEPT_RULES, default_accept_rules};

pub const SOCIAL_POLICY_V: u32 = 1;
pub const MAX_RELAY_TTL_DAYS: u32 = 60;
pub const MAX_ITEM_BYTES: u32 = 65_536;
pub const MAX_BATCH_BYTES: u32 = 262_144;
pub const MAX_REQUESTS_PER_PEER_PER_HOUR: u32 = 5;
pub const MAX_KNOCK_RETRY_AFTER_HOURS: u32 = 720;

fn default_envelope_value() -> Envelope {
    serde_json::from_value(serde_json::json!({
        "id": "social-policy",
        "rev": 1,
        "updated_at": 0,
        "deleted_at": null,
        "v": SOCIAL_POLICY_V
    }))
    .expect("the built-in social policy envelope is valid")
}

fn default_policy_bounds() -> PolicyBounds {
    PolicyBounds::default()
}

/// whether direct friend requests are accepted from everyone or nobody.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestMode {
    Everyone,
    Nobody,
}

/// the only supported source policy for friend digests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DigestSource {
    Friends,
}

/// whether an indirect request follows direct request policy or is dropped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IndirectRequestMode {
    SameAsDirect,
    Drop,
}

/// the audience permitted to receive shares.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShareAudience {
    Friends,
    Groups,
    Everyone,
    Nobody,
}

/// one ordered accept-rule policy and related intake choices.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AcceptSettings {
    pub rules: Vec<AcceptRule>,
    pub digests_from: DigestSource,
    pub relayed_requests: IndirectRequestMode,
    pub gossip_invites: IndirectRequestMode,
    pub shares_from: ShareAudience,
}

impl Default for AcceptSettings {
    fn default() -> Self {
        Self {
            rules: default_accept_rules().into(),
            digests_from: DigestSource::Friends,
            relayed_requests: IndirectRequestMode::SameAsDirect,
            gossip_invites: IndirectRequestMode::SameAsDirect,
            shares_from: ShareAudience::Friends,
        }
    }
}

/// the parameter-free condition vocabulary used by app bounds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcceptConditionKind {
    IsFriend,
    HasOutboundRequest,
    FriendStatusIs,
    VouchedBy,
    KnownIdentity,
    HasAccessElsewhere,
    RelayedBy,
    ValidInviteCode,
}

impl AcceptConditionKind {
    fn of(condition: &AcceptCondition) -> Self {
        match condition {
            AcceptCondition::IsFriend {} => Self::IsFriend,
            AcceptCondition::HasOutboundRequest {} => Self::HasOutboundRequest,
            AcceptCondition::FriendStatusIs { .. } => Self::FriendStatusIs,
            AcceptCondition::VouchedBy { .. } => Self::VouchedBy,
            AcceptCondition::KnownIdentity {} => Self::KnownIdentity,
            AcceptCondition::HasAccessElsewhere { .. } => Self::HasAccessElsewhere,
            AcceptCondition::RelayedBy { .. } => Self::RelayedBy,
            AcceptCondition::ValidInviteCode {} => Self::ValidInviteCode,
        }
    }
}

/// an item kind's relay authorization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayKindRule {
    PassThrough,
    Drop,
}

/// one exact core or namespaced relay kind rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RelayKindOverride {
    #[serde(default)]
    pub namespace: Option<String>,
    pub kind: String,
    pub rule: RelayKindRule,
}

/// namespace-level rules for namespaced relay items.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RelayNamespaceRule {
    #[serde(rename = "default")]
    pub default_rule: RelayKindRule,
    pub overrides: BTreeMap<String, RelayKindRule>,
}

impl Default for RelayNamespaceRule {
    fn default() -> Self {
        Self {
            default_rule: RelayKindRule::PassThrough,
            overrides: BTreeMap::new(),
        }
    }
}

/// which group identifiers an app permits for group-scoped relay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum GroupIdBounds {
    Any,
    Only { ids: Vec<String> },
}

/// app limits for relay scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RelayScopeBounds {
    pub friends: bool,
    pub groups: GroupIdBounds,
}

impl Default for RelayScopeBounds {
    fn default() -> Self {
        Self {
            friends: false,
            groups: GroupIdBounds::Only { ids: Vec::new() },
        }
    }
}

/// app rules for namespaces; missing entries inherit `default_rule`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct NamespaceBounds {
    pub default_rule: RelayKindRule,
    pub overrides: BTreeMap<String, RelayKindRule>,
}

impl Default for NamespaceBounds {
    fn default() -> Self {
        Self {
            default_rule: RelayKindRule::Drop,
            overrides: BTreeMap::new(),
        }
    }
}

/// app rules for exact relay kind pairs; missing entries inherit `default_rule`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct KindBounds {
    pub default_rule: RelayKindRule,
    pub overrides: Vec<RelayKindOverride>,
}

impl Default for KindBounds {
    fn default() -> Self {
        Self {
            default_rule: RelayKindRule::Drop,
            overrides: Vec::new(),
        }
    }
}

/// the scope a user selected for relaying.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RelayScope {
    Friends,
    Groups { ids: Vec<String> },
}

impl Serialize for RelayScope {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Friends => serializer.serialize_str("friends"),
            Self::Groups { ids } => {
                #[derive(Serialize)]
                struct GroupScope<'a> {
                    groups: &'a [String],
                }
                GroupScope { groups: ids }.serialize(serializer)
            }
        }
    }
}

impl<'de> Deserialize<'de> for RelayScope {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged, deny_unknown_fields)]
        enum RawScope {
            Name(String),
            Groups { groups: Vec<String> },
        }
        match RawScope::deserialize(deserializer)? {
            RawScope::Name(name) if name == "friends" => Ok(Self::Friends),
            RawScope::Name(_) => Err(de::Error::custom("unknown relay scope")),
            RawScope::Groups { groups } => Ok(Self::Groups { ids: groups }),
        }
    }
}

/// relay payload and routing policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RelayPolicy {
    pub scope: RelayScope,
    pub carries: Vec<ProfileField>,
    pub ttl_days: u32,
    pub outcome_retention_days: u32,
    pub kinds: Vec<RelayKindOverride>,
    pub namespaces: RelayNamespaceRule,
    pub max_item_bytes: u32,
    pub max_batch_bytes: u32,
}

impl Default for RelayPolicy {
    fn default() -> Self {
        Self {
            scope: RelayScope::Friends,
            carries: vec![
                ProfileField::Name,
                ProfileField::Avatar,
                ProfileField::Bio,
                ProfileField::Accent,
                ProfileField::Apps,
            ],
            ttl_days: MAX_RELAY_TTL_DAYS,
            outcome_retention_days: MAX_RELAY_TTL_DAYS,
            kinds: vec![
                RelayKindOverride {
                    namespace: None,
                    kind: "friend-request".into(),
                    rule: RelayKindRule::PassThrough,
                },
                RelayKindOverride {
                    namespace: None,
                    kind: "friend-outcome".into(),
                    rule: RelayKindRule::PassThrough,
                },
            ],
            namespaces: RelayNamespaceRule::default(),
            max_item_bytes: MAX_ITEM_BYTES,
            max_batch_bytes: MAX_BATCH_BYTES,
        }
    }
}

/// fixed v1 abuse ceilings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AbuseLimits {
    pub max_pending_per_peer: u32,
    pub requests_per_peer_per_hour: u32,
}

impl Default for AbuseLimits {
    fn default() -> Self {
        Self {
            max_pending_per_peer: 1,
            requests_per_peer_per_hour: MAX_REQUESTS_PER_PEER_PER_HOUR,
        }
    }
}

/// blocked-peer behavior.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockedMode {
    DropAndWithdraw,
}

/// blocked-peer handling policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BlockedHandling {
    pub mode: BlockedMode,
}

impl Default for BlockedHandling {
    fn default() -> Self {
        Self {
            mode: BlockedMode::DropAndWithdraw,
        }
    }
}

/// how long tombstones are retained; `None` means indefinite.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct TombstonePolicy {
    pub retain_days: Option<u32>,
}

/// direct knock intake and retry policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KnockAcceptance {
    Anyone,
    Friends,
}

/// knock policy; v1 does not permit automatic expiry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct KnockSettings {
    pub accept_from: KnockAcceptance,
    pub retry_after_hours: u32,
    pub expire_after_hours: Option<u32>,
}

impl Default for KnockSettings {
    fn default() -> Self {
        Self {
            accept_from: KnockAcceptance::Anyone,
            retry_after_hours: 24,
            expire_after_hours: None,
        }
    }
}

/// app-owned limits applied to a user policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyBounds {
    #[serde(default)]
    pub allowed_request_modes: Vec<RequestMode>,
    #[serde(default)]
    pub allowed_relayed_requests: Vec<IndirectRequestMode>,
    #[serde(default)]
    pub allowed_gossip_invites: Vec<IndirectRequestMode>,
    #[serde(default)]
    pub allowed_share_audiences: Vec<ShareAudience>,
    #[serde(default = "default_minimum_action")]
    pub accept_minimum_action: AcceptAction,
    #[serde(default)]
    pub allowed_accept_conditions: Vec<AcceptConditionKind>,
    #[serde(default)]
    pub allowed_profile_fields: Vec<ProfileField>,
    #[serde(default)]
    pub relay_scope: RelayScopeBounds,
    #[serde(default)]
    pub allowed_namespaces: NamespaceBounds,
    #[serde(default)]
    pub allowed_kinds: KindBounds,
    #[serde(default = "one")]
    pub max_item_bytes: u32,
    #[serde(default = "one")]
    pub max_batch_bytes: u32,
    #[serde(default = "one")]
    pub max_ttl_days: u32,
    #[serde(default = "one")]
    pub max_outcome_retention_days: u32,
    #[serde(default = "one")]
    pub max_requests_per_peer_per_hour: u32,
    /// `None` requires indefinite retention; finite values are minimum days.
    #[serde(default)]
    pub min_tombstone_retain_days: Option<u32>,
    #[serde(default)]
    pub allowed_knock_accept_from: Vec<KnockAcceptance>,
    #[serde(default = "one")]
    pub max_knock_retry_after_hours: u32,
}

fn one() -> u32 {
    1
}

fn default_minimum_action() -> AcceptAction {
    AcceptAction::Accept
}

impl Default for PolicyBounds {
    fn default() -> Self {
        Self {
            allowed_request_modes: vec![RequestMode::Everyone, RequestMode::Nobody],
            allowed_relayed_requests: vec![
                IndirectRequestMode::SameAsDirect,
                IndirectRequestMode::Drop,
            ],
            allowed_gossip_invites: vec![
                IndirectRequestMode::SameAsDirect,
                IndirectRequestMode::Drop,
            ],
            allowed_share_audiences: vec![
                ShareAudience::Friends,
                ShareAudience::Groups,
                ShareAudience::Nobody,
            ],
            accept_minimum_action: AcceptAction::Accept,
            allowed_accept_conditions: vec![
                AcceptConditionKind::IsFriend,
                AcceptConditionKind::HasOutboundRequest,
                AcceptConditionKind::FriendStatusIs,
                AcceptConditionKind::VouchedBy,
                AcceptConditionKind::KnownIdentity,
                AcceptConditionKind::HasAccessElsewhere,
                AcceptConditionKind::RelayedBy,
                AcceptConditionKind::ValidInviteCode,
            ],
            allowed_profile_fields: vec![
                ProfileField::Name,
                ProfileField::Avatar,
                ProfileField::Bio,
                ProfileField::Accent,
                ProfileField::Apps,
            ],
            relay_scope: RelayScopeBounds {
                friends: true,
                groups: GroupIdBounds::Any,
            },
            allowed_namespaces: NamespaceBounds::default(),
            allowed_kinds: KindBounds {
                default_rule: RelayKindRule::Drop,
                overrides: vec![
                    RelayKindOverride {
                        namespace: None,
                        kind: "friend-request".into(),
                        rule: RelayKindRule::PassThrough,
                    },
                    RelayKindOverride {
                        namespace: None,
                        kind: "friend-outcome".into(),
                        rule: RelayKindRule::PassThrough,
                    },
                ],
            },
            max_item_bytes: MAX_ITEM_BYTES,
            max_batch_bytes: MAX_BATCH_BYTES,
            max_ttl_days: MAX_RELAY_TTL_DAYS,
            max_outcome_retention_days: MAX_RELAY_TTL_DAYS,
            max_requests_per_peer_per_hour: MAX_REQUESTS_PER_PEER_PER_HOUR,
            min_tombstone_retain_days: None,
            allowed_knock_accept_from: vec![KnockAcceptance::Friends],
            max_knock_retry_after_hours: MAX_KNOCK_RETRY_AFTER_HOURS,
        }
    }
}

/// invalid policy input. unknown wire enum values are rejected by serde.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PolicyValidationError {
    #[error("invalid policy field {field}: {reason}")]
    InvalidField { field: String, reason: String },
    #[error("accept rule {index} uses unknown authorization condition {kind}")]
    UnknownAuthorizationCondition { index: u32, kind: String },
    #[error("unsupported social policy version {found}; maximum supported version is {maximum}")]
    UnsupportedVersion { found: u32, maximum: u32 },
}

/// persisted user policy record with deterministic defaults.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub struct SocialPolicy {
    pub envelope: Envelope,
    pub ext: Ext,
    pub extra: Extra,
    pub request_mode: RequestMode,
    pub accept: AcceptSettings,
    pub profile: ProfilePolicy,
    pub relay: RelayPolicy,
    pub limits: AbuseLimits,
    pub blocked: BlockedHandling,
    pub tombstones: TombstonePolicy,
    pub knock: KnockSettings,
    /// serialized with the record; `effective_policy` intersects this with
    /// its separately supplied trusted app bound so neither can widen the other.
    pub app_bounds: PolicyBounds,
    unknown_fields: Extra,
}

impl Serialize for SocialPolicy {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Wire<'a> {
            #[serde(flatten)]
            envelope: &'a Envelope,
            ext: Value,
            extra: Value,
            request_mode: RequestMode,
            accept: &'a AcceptSettings,
            profile: &'a ProfilePolicy,
            relay: &'a RelayPolicy,
            limits: &'a AbuseLimits,
            blocked: BlockedHandling,
            tombstones: &'a TombstonePolicy,
            knock: &'a KnockSettings,
            app_bounds: &'a PolicyBounds,
        }

        self.validate().map_err(serde::ser::Error::custom)?;
        let ext = checked_bag(&self.ext, "ext").map_err(serde::ser::Error::custom)?;
        let extra = checked_bag(&self.extra, "extra").map_err(serde::ser::Error::custom)?;
        let unknown = checked_bag(&self.unknown_fields, "unknown fields")
            .map_err(serde::ser::Error::custom)?;
        let mut fields = match unknown {
            Value::Object(fields) => fields,
            _ => {
                return Err(serde::ser::Error::custom(
                    "unknown fields must be an object",
                ));
            }
        };
        let known = serde_json::to_value(Wire {
            envelope: &self.envelope,
            ext,
            extra,
            request_mode: self.request_mode,
            accept: &self.accept,
            profile: &self.profile,
            relay: &self.relay,
            limits: &self.limits,
            blocked: self.blocked,
            tombstones: &self.tombstones,
            knock: &self.knock,
            app_bounds: &self.app_bounds,
        })
        .map_err(serde::ser::Error::custom)?;
        let known = known.as_object().ok_or_else(|| {
            serde::ser::Error::custom("social policy must serialize as an object")
        })?;
        fields.extend(known.clone());
        Value::Object(fields).serialize(serializer)
    }
}

fn checked_bag<T: Serialize>(bag: &T, name: &str) -> Result<Value, String> {
    let value = serde_json::to_value(bag).map_err(|error| error.to_string())?;
    let size = serde_json::to_vec(&value)
        .map_err(|error| error.to_string())?
        .len();
    if size > MAX_EXTRA_BYTES || value_depth(&value) > MAX_EXTRA_DEPTH {
        return Err(format!("{name} exceeds size or depth limit"));
    }
    if !value.is_object() {
        return Err(format!("{name} must be an object"));
    }
    Ok(value)
}

fn value_depth(value: &Value) -> usize {
    match value {
        Value::Array(values) => 1 + values.iter().map(value_depth).max().unwrap_or_default(),
        Value::Object(values) => 1 + values.values().map(value_depth).max().unwrap_or_default(),
        _ => 0,
    }
}

impl<'de> Deserialize<'de> for SocialPolicy {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct RawSocialPolicy {
            #[serde(flatten)]
            envelope: Envelope,
            #[serde(default)]
            ext: Ext,
            #[serde(default)]
            extra: Extra,
            #[serde(default = "default_request_mode")]
            request_mode: RequestMode,
            #[serde(default)]
            accept: AcceptSettings,
            #[serde(default = "default_profile_policy")]
            profile: ProfilePolicy,
            #[serde(default)]
            relay: RelayPolicy,
            #[serde(default)]
            limits: AbuseLimits,
            #[serde(default)]
            blocked: BlockedHandling,
            #[serde(default)]
            tombstones: TombstonePolicy,
            #[serde(default)]
            knock: KnockSettings,
            #[serde(default = "default_policy_bounds")]
            app_bounds: PolicyBounds,
            #[serde(flatten, default)]
            unknown_fields: Extra,
        }

        let mut value = Value::deserialize(deserializer)?;
        let object = value
            .as_object_mut()
            .ok_or_else(|| de::Error::custom("social policy must be a JSON object"))?;
        let defaults = serde_json::to_value(default_envelope_value())
            .map_err(de::Error::custom)?
            .as_object()
            .cloned()
            .ok_or_else(|| de::Error::custom("invalid built-in policy envelope"))?;
        for (key, default) in defaults {
            object.entry(key).or_insert(default);
        }
        let raw: RawSocialPolicy = serde_json::from_value(value).map_err(de::Error::custom)?;
        if raw.ext.was_dropped() {
            return Err(de::Error::custom(
                "ext must be an object within the size and depth limits",
            ));
        }
        if raw.extra.was_dropped() {
            return Err(de::Error::custom(
                "extra must be an object within the size and depth limits",
            ));
        }
        Ok(Self {
            envelope: raw.envelope,
            ext: raw.ext,
            extra: raw.extra,
            request_mode: raw.request_mode,
            accept: raw.accept,
            profile: raw.profile,
            relay: raw.relay,
            limits: raw.limits,
            blocked: raw.blocked,
            tombstones: raw.tombstones,
            knock: raw.knock,
            app_bounds: raw.app_bounds,
            unknown_fields: raw.unknown_fields,
        })
    }
}

impl SocialPolicy {
    /// returns unknown top-level wire fields and their drop status.
    pub fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }
}

fn default_request_mode() -> RequestMode {
    RequestMode::Everyone
}

impl Default for SocialPolicy {
    fn default() -> Self {
        Self {
            envelope: default_envelope_value(),
            ext: Ext::default(),
            extra: Extra::default(),
            request_mode: RequestMode::Everyone,
            accept: AcceptSettings::default(),
            profile: default_profile_policy(),
            relay: RelayPolicy::default(),
            limits: AbuseLimits::default(),
            blocked: BlockedHandling::default(),
            tombstones: TombstonePolicy::default(),
            knock: KnockSettings::default(),
            app_bounds: PolicyBounds::default(),
            unknown_fields: Extra::default(),
        }
    }
}

/// one explanation of a bound that changed or removed an effective value.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
#[serde(deny_unknown_fields)]
pub struct PolicyTraceEntry {
    pub field: String,
    pub user_rule_index: Option<u32>,
    pub app_bound: String,
    pub effective_value: Value,
}

pub type PolicyTrace = Vec<PolicyTraceEntry>;

/// policy fields that may be used by a decision engine.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
#[serde(deny_unknown_fields)]
pub struct EffectiveSocialPolicy {
    pub request_mode: RequestMode,
    pub accept: AcceptSettings,
    pub profile: ProfilePolicy,
    pub relay: RelayPolicy,
    pub limits: AbuseLimits,
    pub blocked: BlockedHandling,
    pub tombstones: TombstonePolicy,
    pub knock: KnockSettings,
    pub trace: PolicyTrace,
}

impl SocialPolicy {
    /// validates the versioned record and all policy-owned values.
    pub fn validate(&self) -> Result<(), PolicyValidationError> {
        if self.envelope.v != SOCIAL_POLICY_V {
            return Err(PolicyValidationError::UnsupportedVersion {
                found: self.envelope.v,
                maximum: SOCIAL_POLICY_V,
            });
        }
        checked_bag(&self.ext, "ext").map_err(|reason| invalid("ext", reason))?;
        checked_bag(&self.extra, "extra").map_err(|reason| invalid("extra", reason))?;
        if self.unknown_fields.was_dropped() {
            return Err(invalid(
                "unknown_fields",
                "was discarded because it exceeded the size or depth limit",
            ));
        }
        checked_bag(&self.unknown_fields, "unknown fields")
            .map_err(|reason| invalid("unknown_fields", reason))?;
        if self.envelope.id.is_empty() {
            return Err(invalid("id", "must not be empty"));
        }
        const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
        if self.envelope.rev > MAX_SAFE_INTEGER {
            return Err(invalid("rev", "must be a nonnegative safe integer"));
        }
        if !(0..=MAX_SAFE_INTEGER as i64).contains(&self.envelope.updated_at) {
            return Err(invalid("updated_at", "must be a nonnegative safe integer"));
        }
        if self
            .envelope
            .deleted_at
            .is_some_and(|value| !(0..=MAX_SAFE_INTEGER as i64).contains(&value))
        {
            return Err(invalid("deleted_at", "must be a nonnegative safe integer"));
        }

        if self.accept.rules.len() > MAX_ACCEPT_RULES {
            return Err(invalid(
                "accept.rules",
                format!("must contain at most {MAX_ACCEPT_RULES} rules"),
            ));
        }
        for (index, rule) in self.accept.rules.iter().enumerate() {
            let field = format!("accept.rules[{index}].when");
            match &rule.r#when {
                AcceptCondition::VouchedBy { source } if source.is_empty() => {
                    return Err(invalid(field, "source must not be empty"));
                }
                AcceptCondition::HasAccessElsewhere { service, .. } if service.is_empty() => {
                    return Err(invalid(field, "service must not be empty"));
                }
                _ => {}
            }
        }
        validate_profile(&self.profile)?;
        validate_relay(&self.relay)?;
        validate_bounds(&self.app_bounds)?;
        validate_limits(&self.limits)?;
        if self.tombstones.retain_days.is_some_and(|days| days == 0) {
            return Err(invalid(
                "tombstones.retain_days",
                "must be positive or null",
            ));
        }
        if self.knock.retry_after_hours == 0
            || self.knock.retry_after_hours > MAX_KNOCK_RETRY_AFTER_HOURS
        {
            return Err(invalid(
                "knock.retry_after_hours",
                format!("must be in 1..={MAX_KNOCK_RETRY_AFTER_HOURS}"),
            ));
        }
        if self.knock.expire_after_hours.is_some() {
            return Err(invalid(
                "knock.expire_after_hours",
                "must be null in policy version 1",
            ));
        }
        Ok(())
    }
}

fn invalid(field: impl Into<String>, reason: impl Into<String>) -> PolicyValidationError {
    PolicyValidationError::InvalidField {
        field: field.into(),
        reason: reason.into(),
    }
}

fn validate_profile(policy: &ProfilePolicy) -> Result<(), PolicyValidationError> {
    for (index, rule) in policy.disclosure.iter().enumerate() {
        if matches!(&rule.audience, ProfileAudience::Group(id) if id.is_empty() || id == "*") {
            return Err(invalid(
                format!("profile.disclosure[{index}].audience"),
                "group id must not be empty or a wildcard",
            ));
        }
    }
    Ok(())
}

fn validate_relay(policy: &RelayPolicy) -> Result<(), PolicyValidationError> {
    if let RelayScope::Groups { ids } = &policy.scope {
        validate_group_ids("relay.scope.ids", ids)?;
        if ids.is_empty() {
            return Err(invalid("relay.scope.ids", "must not be empty"));
        }
    }
    if has_duplicates(&policy.carries) {
        return Err(invalid("relay.carries", "fields must be unique"));
    }
    if !(1..=MAX_RELAY_TTL_DAYS).contains(&policy.ttl_days) {
        return Err(invalid(
            "relay.ttl_days",
            format!("must be in 1..={MAX_RELAY_TTL_DAYS}"),
        ));
    }
    if !(1..=MAX_RELAY_TTL_DAYS).contains(&policy.outcome_retention_days) {
        return Err(invalid(
            "relay.outcome_retention_days",
            format!("must be in 1..={MAX_RELAY_TTL_DAYS}"),
        ));
    }
    validate_kind_overrides("relay.kinds", &policy.kinds)?;
    validate_namespace_rule("relay.namespaces", &policy.namespaces)?;
    if !(1..=MAX_ITEM_BYTES).contains(&policy.max_item_bytes) {
        return Err(invalid(
            "relay.max_item_bytes",
            format!("must be in 1..={MAX_ITEM_BYTES}"),
        ));
    }
    if !(1..=MAX_BATCH_BYTES).contains(&policy.max_batch_bytes) {
        return Err(invalid(
            "relay.max_batch_bytes",
            format!("must be in 1..={MAX_BATCH_BYTES}"),
        ));
    }
    Ok(())
}

fn validate_limits(limits: &AbuseLimits) -> Result<(), PolicyValidationError> {
    if limits.max_pending_per_peer != 1 {
        return Err(invalid(
            "limits.max_pending_per_peer",
            "must equal 1 in policy version 1",
        ));
    }
    if !(1..=MAX_REQUESTS_PER_PEER_PER_HOUR).contains(&limits.requests_per_peer_per_hour) {
        return Err(invalid(
            "limits.requests_per_peer_per_hour",
            format!("must be in 1..={MAX_REQUESTS_PER_PEER_PER_HOUR}"),
        ));
    }
    Ok(())
}

fn validate_bounds(bounds: &PolicyBounds) -> Result<(), PolicyValidationError> {
    validate_relay_scope_bounds(&bounds.relay_scope, "relay_scope")?;
    validate_namespace_bounds(&bounds.allowed_namespaces, "allowed_namespaces")?;
    validate_kind_overrides("allowed_kinds.overrides", &bounds.allowed_kinds.overrides)?;
    for (field, value, max) in [
        ("max_item_bytes", bounds.max_item_bytes, MAX_ITEM_BYTES),
        ("max_batch_bytes", bounds.max_batch_bytes, MAX_BATCH_BYTES),
        ("max_ttl_days", bounds.max_ttl_days, MAX_RELAY_TTL_DAYS),
        (
            "max_outcome_retention_days",
            bounds.max_outcome_retention_days,
            MAX_RELAY_TTL_DAYS,
        ),
        (
            "max_requests_per_peer_per_hour",
            bounds.max_requests_per_peer_per_hour,
            MAX_REQUESTS_PER_PEER_PER_HOUR,
        ),
        (
            "max_knock_retry_after_hours",
            bounds.max_knock_retry_after_hours,
            MAX_KNOCK_RETRY_AFTER_HOURS,
        ),
    ] {
        if !(1..=max).contains(&value) {
            return Err(invalid(
                format!("app_bounds.{field}"),
                format!("must be in 1..={max}"),
            ));
        }
    }
    if bounds
        .min_tombstone_retain_days
        .is_some_and(|days| days == 0)
    {
        return Err(invalid(
            "app_bounds.min_tombstone_retain_days",
            "must be positive or null",
        ));
    }
    Ok(())
}

fn validate_relay_scope_bounds(
    bounds: &RelayScopeBounds,
    prefix: &str,
) -> Result<(), PolicyValidationError> {
    if let GroupIdBounds::Only { ids } = &bounds.groups {
        validate_group_ids(&format!("{prefix}.groups.ids"), ids)?;
    }
    Ok(())
}

fn validate_group_ids(field: &str, ids: &[String]) -> Result<(), PolicyValidationError> {
    if ids.iter().any(String::is_empty) {
        return Err(invalid(field, "group ids must not be empty"));
    }
    if has_duplicates(ids) {
        return Err(invalid(field, "group ids must be unique"));
    }
    Ok(())
}

fn validate_namespace_rule(
    field: &str,
    rule: &RelayNamespaceRule,
) -> Result<(), PolicyValidationError> {
    if rule.overrides.keys().any(String::is_empty) {
        return Err(invalid(
            format!("{field}.overrides"),
            "namespace identifiers must not be empty",
        ));
    }
    Ok(())
}

fn validate_namespace_bounds(
    bounds: &NamespaceBounds,
    field: &str,
) -> Result<(), PolicyValidationError> {
    if bounds.overrides.keys().any(String::is_empty) {
        return Err(invalid(
            format!("{field}.overrides"),
            "namespace identifiers must not be empty",
        ));
    }
    Ok(())
}

fn validate_kind_overrides(
    field: &str,
    overrides: &[RelayKindOverride],
) -> Result<(), PolicyValidationError> {
    let mut keys = BTreeSet::new();
    for (index, entry) in overrides.iter().enumerate() {
        if entry.kind.is_empty() {
            return Err(invalid(
                format!("{field}[{index}].kind"),
                "kind name must not be empty",
            ));
        }
        if entry.namespace.as_ref().is_some_and(String::is_empty) {
            return Err(invalid(
                format!("{field}[{index}].namespace"),
                "namespace identifier must not be empty",
            ));
        }
        if !keys.insert((entry.namespace.as_deref(), entry.kind.as_str())) {
            return Err(invalid(
                field,
                "kind overrides must be unique by exact namespace and kind",
            ));
        }
    }
    Ok(())
}

fn has_duplicates<T: PartialEq>(values: &[T]) -> bool {
    values
        .iter()
        .enumerate()
        .any(|(index, value)| values[..index].contains(value))
}

/// applies user policy and trusted app bounds without mutating either input.
pub fn effective_policy(
    user: &SocialPolicy,
    bounds: &PolicyBounds,
) -> Result<EffectiveSocialPolicy, PolicyValidationError> {
    user.validate()?;
    validate_bounds(bounds)?;
    let bounds = intersect_bounds(&user.app_bounds, bounds);
    let mut trace = Vec::new();

    let request_mode = if bounds.allowed_request_modes.contains(&user.request_mode) {
        user.request_mode
    } else {
        trace_value(
            &mut trace,
            "request_mode",
            None,
            "app_bounds.allowed_request_modes",
            serde_json::json!("nobody"),
        );
        RequestMode::Nobody
    };

    let mut accept = user.accept.clone();
    let mut rules = Vec::with_capacity(accept.rules.len());
    for (index, rule) in user.accept.rules.iter().enumerate() {
        let kind = AcceptConditionKind::of(&rule.r#when);
        if !bounds.allowed_accept_conditions.contains(&kind) {
            trace_value(
                &mut trace,
                format!("accept.rules[{index}]"),
                Some(index as u32),
                "app_bounds.allowed_accept_conditions",
                Value::Null,
            );
            continue;
        }
        let mut effective_rule = rule.clone();
        if action_rank(effective_rule.r#then) < action_rank(bounds.accept_minimum_action) {
            effective_rule.r#then = bounds.accept_minimum_action;
            trace_serialized(
                &mut trace,
                format!("accept.rules[{index}].then"),
                Some(index as u32),
                "app_bounds.accept_minimum_action",
                &effective_rule.r#then,
            )?;
        }
        rules.push(effective_rule);
    }
    accept.rules = rules;
    if !bounds
        .allowed_relayed_requests
        .contains(&accept.relayed_requests)
    {
        accept.relayed_requests = IndirectRequestMode::Drop;
        trace_value(
            &mut trace,
            "accept.relayed_requests",
            None,
            "app_bounds.allowed_relayed_requests",
            serde_json::json!("drop"),
        );
    }
    if !bounds
        .allowed_gossip_invites
        .contains(&accept.gossip_invites)
    {
        accept.gossip_invites = IndirectRequestMode::Drop;
        trace_value(
            &mut trace,
            "accept.gossip_invites",
            None,
            "app_bounds.allowed_gossip_invites",
            serde_json::json!("drop"),
        );
    }
    if !bounds.allowed_share_audiences.contains(&accept.shares_from) {
        accept.shares_from = ShareAudience::Nobody;
        trace_value(
            &mut trace,
            "accept.shares_from",
            None,
            "app_bounds.allowed_share_audiences",
            serde_json::json!("nobody"),
        );
    }

    let mut profile = user.profile.clone();
    for (index, rule) in profile.disclosure.iter_mut().enumerate() {
        let filtered: Vec<_> = rule
            .fields
            .iter()
            .copied()
            .filter(|field| bounds.allowed_profile_fields.contains(field))
            .collect();
        if filtered != rule.fields {
            rule.fields = filtered;
            trace_serialized(
                &mut trace,
                format!("profile.disclosure[{index}].fields"),
                None,
                "app_bounds.allowed_profile_fields",
                &rule.fields,
            )?;
        }
    }
    let relay_disclosure_fields = evaluate_profile_disclosure(
        Some(&profile),
        Some(&ProfileAudienceFacts {
            audiences: vec![ProfileAudience::Relay],
            groups: Vec::new(),
        }),
        Some(&bounds.allowed_profile_fields),
    )
    .map(|disclosure| disclosure.fields)
    .unwrap_or_default();
    let mut relay = user.relay.clone();

    relay.scope = effective_scope(&user.relay.scope, &bounds.relay_scope, &mut trace);
    let app_bounded_carries: Vec<_> = relay
        .carries
        .iter()
        .copied()
        .filter(|field| bounds.allowed_profile_fields.contains(field))
        .collect();
    let carries: Vec<_> = app_bounded_carries
        .iter()
        .copied()
        .filter(|field| relay_disclosure_fields.contains(field))
        .collect();
    if carries != relay.carries {
        relay.carries = carries;
        if app_bounded_carries.len() != user.relay.carries.len() {
            trace_serialized(
                &mut trace,
                "relay.carries",
                None,
                "app_bounds.allowed_profile_fields",
                &relay.carries,
            )?;
        }
    }
    relay.ttl_days = bounded_maximum(
        relay.ttl_days,
        bounds.max_ttl_days,
        &mut trace,
        "relay.ttl_days",
        "app_bounds.max_ttl_days",
    );
    relay.outcome_retention_days = bounded_maximum(
        relay.outcome_retention_days,
        bounds.max_outcome_retention_days,
        &mut trace,
        "relay.outcome_retention_days",
        "app_bounds.max_outcome_retention_days",
    );
    apply_relay_rules(&mut relay, &bounds, &mut trace)?;
    relay.max_item_bytes = bounded_maximum(
        relay.max_item_bytes,
        bounds.max_item_bytes,
        &mut trace,
        "relay.max_item_bytes",
        "app_bounds.max_item_bytes",
    );
    relay.max_batch_bytes = bounded_maximum(
        relay.max_batch_bytes,
        bounds.max_batch_bytes,
        &mut trace,
        "relay.max_batch_bytes",
        "app_bounds.max_batch_bytes",
    );

    let mut limits = user.limits.clone();
    limits.requests_per_peer_per_hour = bounded_maximum(
        limits.requests_per_peer_per_hour,
        bounds.max_requests_per_peer_per_hour,
        &mut trace,
        "limits.requests_per_peer_per_hour",
        "app_bounds.max_requests_per_peer_per_hour",
    );
    let mut tombstones = user.tombstones.clone();
    if let Some(user_days) = tombstones.retain_days {
        match bounds.min_tombstone_retain_days {
            None => {
                tombstones.retain_days = None;
                trace_value(
                    &mut trace,
                    "tombstones.retain_days",
                    None,
                    "app_bounds.min_tombstone_retain_days",
                    Value::Null,
                );
            }
            Some(minimum) if user_days < minimum => {
                tombstones.retain_days = Some(minimum);
                trace_value(
                    &mut trace,
                    "tombstones.retain_days",
                    None,
                    "app_bounds.min_tombstone_retain_days",
                    serde_json::json!(minimum),
                );
            }
            Some(_) => {}
        }
    }
    let mut knock = user.knock.clone();
    if !bounds
        .allowed_knock_accept_from
        .contains(&knock.accept_from)
    {
        knock.accept_from = KnockAcceptance::Friends;
        trace_value(
            &mut trace,
            "knock.accept_from",
            None,
            "app_bounds.allowed_knock_accept_from",
            serde_json::json!("friends"),
        );
    }
    knock.retry_after_hours = bounded_maximum(
        knock.retry_after_hours,
        bounds.max_knock_retry_after_hours,
        &mut trace,
        "knock.retry_after_hours",
        "app_bounds.max_knock_retry_after_hours",
    );

    Ok(EffectiveSocialPolicy {
        request_mode,
        accept,
        profile,
        relay,
        limits,
        blocked: user.blocked,
        tombstones,
        knock,
        trace,
    })
}

fn action_rank(action: AcceptAction) -> u8 {
    match action {
        AcceptAction::Accept => 0,
        AcceptAction::Pending => 1,
        AcceptAction::Reject => 2,
        AcceptAction::Ignore => 3,
    }
}

fn trace_value(
    trace: &mut PolicyTrace,
    field: impl Into<String>,
    user_rule_index: Option<u32>,
    app_bound: &str,
    effective_value: Value,
) {
    trace.push(PolicyTraceEntry {
        field: field.into(),
        user_rule_index,
        app_bound: app_bound.into(),
        effective_value,
    });
}

fn trace_serialized<T: Serialize>(
    trace: &mut PolicyTrace,
    field: impl Into<String>,
    user_rule_index: Option<u32>,
    app_bound: &str,
    value: &T,
) -> Result<(), PolicyValidationError> {
    let field = field.into();
    let value = serde_json::to_value(value)
        .map_err(|error| invalid(&field, format!("trace value is not JSON: {error}")))?;
    trace_value(trace, field, user_rule_index, app_bound, value);
    Ok(())
}

fn bounded_maximum(
    user: u32,
    maximum: u32,
    trace: &mut PolicyTrace,
    field: &str,
    app_bound: &str,
) -> u32 {
    if user > maximum {
        trace_value(trace, field, None, app_bound, serde_json::json!(maximum));
        maximum
    } else {
        user
    }
}

fn effective_scope(
    user: &RelayScope,
    bounds: &RelayScopeBounds,
    trace: &mut PolicyTrace,
) -> RelayScope {
    match user {
        RelayScope::Friends if bounds.friends => RelayScope::Friends,
        RelayScope::Friends => {
            let value = RelayScope::Groups { ids: Vec::new() };
            trace_value(
                trace,
                "relay.scope",
                None,
                "app_bounds.relay_scope.friends",
                serde_json::json!({"groups":[]}),
            );
            value
        }
        RelayScope::Groups { ids } => {
            let effective: Vec<_> = match &bounds.groups {
                GroupIdBounds::Any => ids.clone(),
                GroupIdBounds::Only { ids: allowed } => ids
                    .iter()
                    .filter(|id| allowed.contains(id))
                    .cloned()
                    .collect(),
            };
            if effective != *ids {
                trace_value(
                    trace,
                    "relay.scope.ids",
                    None,
                    "app_bounds.relay_scope.groups",
                    Value::Array(effective.iter().cloned().map(Value::String).collect()),
                );
            }
            RelayScope::Groups { ids: effective }
        }
    }
}

fn apply_relay_rules(
    relay: &mut RelayPolicy,
    bounds: &PolicyBounds,
    trace: &mut PolicyTrace,
) -> Result<(), PolicyValidationError> {
    let user_default = relay.namespaces.default_rule;
    let user_namespace_rules = relay.namespaces.clone();
    for bound in &bounds.allowed_kinds.overrides {
        if relay
            .kinds
            .iter()
            .any(|entry| entry.namespace == bound.namespace && entry.kind == bound.kind)
        {
            continue;
        }
        let inherited_user_rule = bound
            .namespace
            .as_ref()
            .map(|namespace| {
                user_namespace_rules
                    .overrides
                    .get(namespace)
                    .copied()
                    .unwrap_or(user_namespace_rules.default_rule)
            })
            .unwrap_or(RelayKindRule::Drop);
        relay.kinds.push(RelayKindOverride {
            namespace: bound.namespace.clone(),
            kind: bound.kind.clone(),
            rule: inherited_user_rule,
        });
    }
    let mut namespace_default = stricter_rule(user_default, bounds.allowed_namespaces.default_rule);
    let mut namespace_keys: BTreeSet<String> = relay.namespaces.overrides.keys().cloned().collect();
    namespace_keys.extend(bounds.allowed_namespaces.overrides.keys().cloned());
    let mut effective_namespaces = BTreeMap::new();
    for namespace in namespace_keys {
        let user_rule = relay
            .namespaces
            .overrides
            .get(&namespace)
            .copied()
            .unwrap_or(user_default);
        let app_rule = bounds
            .allowed_namespaces
            .overrides
            .get(&namespace)
            .copied()
            .unwrap_or(bounds.allowed_namespaces.default_rule);
        let effective = stricter_rule(user_rule, app_rule);
        effective_namespaces.insert(namespace, effective);
    }

    for (index, entry) in relay.kinds.iter_mut().enumerate() {
        let app_rule = bounds
            .allowed_kinds
            .overrides
            .iter()
            .find(|bound| bound.namespace == entry.namespace && bound.kind == entry.kind)
            .map(|bound| bound.rule)
            .unwrap_or(bounds.allowed_kinds.default_rule);
        let (user_namespace_rule, app_namespace_rule) = entry
            .namespace
            .as_ref()
            .map(|namespace| {
                (
                    user_namespace_rules
                        .overrides
                        .get(namespace)
                        .copied()
                        .unwrap_or(user_namespace_rules.default_rule),
                    bounds
                        .allowed_namespaces
                        .overrides
                        .get(namespace)
                        .copied()
                        .unwrap_or(bounds.allowed_namespaces.default_rule),
                )
            })
            .unwrap_or((RelayKindRule::PassThrough, RelayKindRule::PassThrough));
        let namespace_passes = user_namespace_rule == RelayKindRule::PassThrough
            && app_namespace_rule == RelayKindRule::PassThrough;
        if entry.namespace.is_some()
            && bounds.allowed_kinds.default_rule == RelayKindRule::Drop
            && entry.rule == RelayKindRule::PassThrough
            && app_rule == RelayKindRule::PassThrough
            && namespace_passes
        {
            return Err(invalid(
                "relay.kinds",
                "an exact namespaced allow cannot be represented while the app kind default is drop",
            ));
        }
        let effective = if entry.rule == RelayKindRule::PassThrough
            && app_rule == RelayKindRule::PassThrough
            && namespace_passes
        {
            RelayKindRule::PassThrough
        } else {
            RelayKindRule::Drop
        };
        if effective != entry.rule {
            entry.rule = effective;
            let bound = if app_rule == RelayKindRule::Drop {
                "app_bounds.allowed_kinds"
            } else if app_namespace_rule == RelayKindRule::Drop {
                "app_bounds.allowed_namespaces"
            } else {
                continue;
            };
            trace_serialized(
                trace,
                format!("relay.kinds[{index}].rule"),
                None,
                bound,
                &RelayKindRule::Drop,
            )?;
        }
    }

    // a namespace allow could otherwise become an implicit allow for an unlisted kind.
    let mut kind_default_clamped_overrides = BTreeSet::new();
    let default_clamped_by_kind = bounds.allowed_kinds.default_rule == RelayKindRule::Drop
        && namespace_default == RelayKindRule::PassThrough;
    if default_clamped_by_kind {
        namespace_default = RelayKindRule::Drop;
    }
    if bounds.allowed_kinds.default_rule == RelayKindRule::Drop {
        for (namespace, effective) in &mut effective_namespaces {
            if *effective == RelayKindRule::PassThrough {
                *effective = RelayKindRule::Drop;
                kind_default_clamped_overrides.insert(namespace.clone());
            }
        }
    }

    if namespace_default != user_default {
        relay.namespaces.default_rule = namespace_default;
        trace_value(
            trace,
            "relay.namespaces.default",
            None,
            if default_clamped_by_kind {
                "app_bounds.allowed_kinds.default_rule"
            } else {
                "app_bounds.allowed_namespaces.default_rule"
            },
            serde_json::json!("drop"),
        );
    }
    for (namespace, effective) in &effective_namespaces {
        let user_rule = user_namespace_rules
            .overrides
            .get(namespace)
            .copied()
            .unwrap_or(user_default);
        if effective != &user_rule {
            trace_serialized(
                trace,
                format!("relay.namespaces.overrides.{namespace}"),
                None,
                if kind_default_clamped_overrides.contains(namespace) {
                    "app_bounds.allowed_kinds.default_rule"
                } else {
                    "app_bounds.allowed_namespaces"
                },
                effective,
            )?;
        }
    }
    relay.namespaces.overrides = effective_namespaces;
    Ok(())
}

fn stricter_rule(user: RelayKindRule, app: RelayKindRule) -> RelayKindRule {
    if user == RelayKindRule::PassThrough && app == RelayKindRule::PassThrough {
        RelayKindRule::PassThrough
    } else {
        RelayKindRule::Drop
    }
}

fn intersect_bounds(left: &PolicyBounds, right: &PolicyBounds) -> PolicyBounds {
    let scopes_groups = match (&left.relay_scope.groups, &right.relay_scope.groups) {
        (GroupIdBounds::Any, GroupIdBounds::Any) => GroupIdBounds::Any,
        (GroupIdBounds::Any, GroupIdBounds::Only { ids })
        | (GroupIdBounds::Only { ids }, GroupIdBounds::Any) => {
            GroupIdBounds::Only { ids: ids.clone() }
        }
        (GroupIdBounds::Only { ids: a }, GroupIdBounds::Only { ids: b }) => GroupIdBounds::Only {
            ids: a.iter().filter(|id| b.contains(id)).cloned().collect(),
        },
    };
    let mut namespace_overrides = BTreeMap::new();
    let mut namespace_keys: BTreeSet<String> =
        left.allowed_namespaces.overrides.keys().cloned().collect();
    namespace_keys.extend(right.allowed_namespaces.overrides.keys().cloned());
    for key in namespace_keys {
        let a = left
            .allowed_namespaces
            .overrides
            .get(&key)
            .copied()
            .unwrap_or(left.allowed_namespaces.default_rule);
        let b = right
            .allowed_namespaces
            .overrides
            .get(&key)
            .copied()
            .unwrap_or(right.allowed_namespaces.default_rule);
        namespace_overrides.insert(key, stricter_rule(a, b));
    }
    let mut kind_overrides = Vec::new();
    let mut kind_keys: Vec<(Option<String>, String)> = left
        .allowed_kinds
        .overrides
        .iter()
        .chain(right.allowed_kinds.overrides.iter())
        .map(|entry| (entry.namespace.clone(), entry.kind.clone()))
        .collect();
    kind_keys.sort();
    kind_keys.dedup();
    for (namespace, kind) in kind_keys {
        let a = left
            .allowed_kinds
            .overrides
            .iter()
            .find(|entry| entry.namespace == namespace && entry.kind == kind)
            .map(|entry| entry.rule)
            .unwrap_or(left.allowed_kinds.default_rule);
        let b = right
            .allowed_kinds
            .overrides
            .iter()
            .find(|entry| entry.namespace == namespace && entry.kind == kind)
            .map(|entry| entry.rule)
            .unwrap_or(right.allowed_kinds.default_rule);
        kind_overrides.push(RelayKindOverride {
            namespace,
            kind,
            rule: stricter_rule(a, b),
        });
    }

    PolicyBounds {
        allowed_request_modes: intersect_values(
            &left.allowed_request_modes,
            &right.allowed_request_modes,
        ),
        allowed_relayed_requests: intersect_values(
            &left.allowed_relayed_requests,
            &right.allowed_relayed_requests,
        ),
        allowed_gossip_invites: intersect_values(
            &left.allowed_gossip_invites,
            &right.allowed_gossip_invites,
        ),
        allowed_share_audiences: intersect_values(
            &left.allowed_share_audiences,
            &right.allowed_share_audiences,
        ),
        accept_minimum_action: if action_rank(left.accept_minimum_action)
            >= action_rank(right.accept_minimum_action)
        {
            left.accept_minimum_action
        } else {
            right.accept_minimum_action
        },
        allowed_accept_conditions: intersect_values(
            &left.allowed_accept_conditions,
            &right.allowed_accept_conditions,
        ),
        allowed_profile_fields: intersect_values(
            &left.allowed_profile_fields,
            &right.allowed_profile_fields,
        ),
        relay_scope: RelayScopeBounds {
            friends: left.relay_scope.friends && right.relay_scope.friends,
            groups: scopes_groups,
        },
        allowed_namespaces: NamespaceBounds {
            default_rule: stricter_rule(
                left.allowed_namespaces.default_rule,
                right.allowed_namespaces.default_rule,
            ),
            overrides: namespace_overrides,
        },
        allowed_kinds: KindBounds {
            default_rule: stricter_rule(
                left.allowed_kinds.default_rule,
                right.allowed_kinds.default_rule,
            ),
            overrides: kind_overrides,
        },
        max_item_bytes: left.max_item_bytes.min(right.max_item_bytes),
        max_batch_bytes: left.max_batch_bytes.min(right.max_batch_bytes),
        max_ttl_days: left.max_ttl_days.min(right.max_ttl_days),
        max_outcome_retention_days: left
            .max_outcome_retention_days
            .min(right.max_outcome_retention_days),
        max_requests_per_peer_per_hour: left
            .max_requests_per_peer_per_hour
            .min(right.max_requests_per_peer_per_hour),
        min_tombstone_retain_days: match (
            left.min_tombstone_retain_days,
            right.min_tombstone_retain_days,
        ) {
            (Some(a), Some(b)) => Some(a.max(b)),
            _ => None,
        },
        allowed_knock_accept_from: intersect_values(
            &left.allowed_knock_accept_from,
            &right.allowed_knock_accept_from,
        ),
        max_knock_retry_after_hours: left
            .max_knock_retry_after_hours
            .min(right.max_knock_retry_after_hours),
    }
}

fn intersect_values<T: PartialEq + Clone>(left: &[T], right: &[T]) -> Vec<T> {
    left.iter()
        .filter(|value| right.contains(value))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acl::Role;

    fn rule(condition: AcceptCondition, action: AcceptAction) -> AcceptRule {
        AcceptRule {
            r#when: condition,
            r#then: action,
        }
    }

    fn kind(namespace: Option<&str>, name: &str, rule: RelayKindRule) -> RelayKindOverride {
        RelayKindOverride {
            namespace: namespace.map(str::to_owned),
            kind: name.to_owned(),
            rule,
        }
    }

    #[test]
    fn default_envelope() {
        let policy = SocialPolicy::default();
        assert_eq!(
            (
                policy.envelope.id.as_str(),
                policy.envelope.rev,
                policy.envelope.updated_at,
                policy.envelope.deleted_at,
                policy.envelope.v,
            ),
            ("social-policy", 1, 0, None, SOCIAL_POLICY_V)
        );
        assert!(policy.ext.namespaces().next().is_none());
        assert!(policy.extra.iter().next().is_none());
        let wire = serde_json::to_value(&policy).unwrap();
        assert_eq!(wire["ext"], serde_json::json!({}));
        assert_eq!(wire["extra"], serde_json::json!({}));
        assert!(policy.validate().is_ok());
    }

    #[test]
    fn default_rules() {
        let accept = SocialPolicy::default().accept;
        let rules = accept.rules;
        assert_eq!(rules, default_accept_rules());
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0].r#then, AcceptAction::Accept);
        assert_eq!(rules[1].r#then, AcceptAction::Accept);
        assert!(matches!(rules[0].r#when, AcceptCondition::IsFriend {}));
        assert!(matches!(
            rules[1].r#when,
            AcceptCondition::HasOutboundRequest {}
        ));
        assert_eq!(accept.digests_from, DigestSource::Friends);
        assert_eq!(accept.relayed_requests, IndirectRequestMode::SameAsDirect);
        assert_eq!(accept.gossip_invites, IndirectRequestMode::SameAsDirect);
        assert_eq!(accept.shares_from, ShareAudience::Friends);
        assert_eq!(
            serde_json::to_value(RelayScope::Friends).unwrap(),
            serde_json::json!("friends")
        );
        assert_eq!(
            serde_json::to_value(RelayScope::Groups {
                ids: vec!["home".into()]
            })
            .unwrap(),
            serde_json::json!({"groups":["home"]})
        );
    }

    #[test]
    fn default_disclosure() {
        let disclosure = SocialPolicy::default().profile.disclosure;
        assert_eq!(
            disclosure
                .iter()
                .map(|rule| rule.audience.clone())
                .collect::<Vec<_>>(),
            vec![
                ProfileAudience::Requester,
                ProfileAudience::AnyGroup,
                ProfileAudience::Friend,
                ProfileAudience::Relay,
                ProfileAudience::Stranger,
            ]
        );
        let all_fields = vec![
            ProfileField::Name,
            ProfileField::Avatar,
            ProfileField::Bio,
            ProfileField::Accent,
            ProfileField::Apps,
        ];
        assert_eq!(disclosure[0].fields, all_fields);
        assert_eq!(disclosure[1].fields, all_fields);
        assert_eq!(disclosure[2].fields, all_fields);
        assert_eq!(disclosure[3].fields, all_fields);
        assert!(disclosure[4].fields.is_empty());
        assert_eq!(
            serde_json::to_value(&disclosure[1].audience).unwrap(),
            serde_json::json!("group:*")
        );
    }

    #[test]
    fn default_limits() {
        let policy = SocialPolicy::default();
        assert_eq!(
            policy.limits,
            AbuseLimits {
                max_pending_per_peer: 1,
                requests_per_peer_per_hour: 5,
            }
        );
        assert_eq!(policy.relay.ttl_days, 60);
        assert_eq!(policy.relay.outcome_retention_days, 60);
        assert_eq!(policy.relay.max_item_bytes, 65_536);
        assert_eq!(policy.relay.max_batch_bytes, 262_144);
        assert_eq!(policy.tombstones.retain_days, None);
        assert_eq!(policy.knock.accept_from, KnockAcceptance::Anyone);
        assert_eq!(policy.knock.retry_after_hours, 24);
        assert_eq!(policy.knock.expire_after_hours, None);
        assert_eq!(policy.blocked.mode, BlockedMode::DropAndWithdraw);
        assert_eq!(
            policy.relay.kinds,
            vec![
                kind(None, "friend-request", RelayKindRule::PassThrough),
                kind(None, "friend-outcome", RelayKindRule::PassThrough),
            ]
        );
        assert_eq!(
            policy.relay.namespaces,
            RelayNamespaceRule {
                default_rule: RelayKindRule::PassThrough,
                overrides: BTreeMap::new(),
            }
        );
    }

    #[test]
    fn default_bound_denies_unknown_namespace() {
        let bounds = PolicyBounds::default();
        assert_eq!(
            bounds.allowed_request_modes,
            vec![RequestMode::Everyone, RequestMode::Nobody]
        );
        assert_eq!(
            bounds.allowed_relayed_requests,
            vec![IndirectRequestMode::SameAsDirect, IndirectRequestMode::Drop]
        );
        assert_eq!(
            bounds.allowed_gossip_invites,
            vec![IndirectRequestMode::SameAsDirect, IndirectRequestMode::Drop]
        );
        assert_eq!(
            bounds.allowed_share_audiences,
            vec![
                ShareAudience::Friends,
                ShareAudience::Groups,
                ShareAudience::Nobody
            ]
        );
        assert_eq!(bounds.accept_minimum_action, AcceptAction::Accept);
        assert_eq!(
            bounds.allowed_accept_conditions,
            vec![
                AcceptConditionKind::IsFriend,
                AcceptConditionKind::HasOutboundRequest,
                AcceptConditionKind::FriendStatusIs,
                AcceptConditionKind::VouchedBy,
                AcceptConditionKind::KnownIdentity,
                AcceptConditionKind::HasAccessElsewhere,
                AcceptConditionKind::RelayedBy,
                AcceptConditionKind::ValidInviteCode,
            ]
        );
        assert_eq!(
            bounds.allowed_profile_fields,
            vec![
                ProfileField::Name,
                ProfileField::Avatar,
                ProfileField::Bio,
                ProfileField::Accent,
                ProfileField::Apps,
            ]
        );
        assert!(bounds.relay_scope.friends);
        assert_eq!(bounds.relay_scope.groups, GroupIdBounds::Any);
        assert_eq!(bounds.allowed_namespaces.default_rule, RelayKindRule::Drop);
        assert_eq!(bounds.allowed_namespaces.overrides.len(), 0);
        assert_eq!(bounds.allowed_kinds.default_rule, RelayKindRule::Drop);
        assert_eq!(
            bounds.allowed_kinds.overrides,
            vec![
                kind(None, "friend-request", RelayKindRule::PassThrough),
                kind(None, "friend-outcome", RelayKindRule::PassThrough),
            ]
        );
        assert_eq!(bounds.max_item_bytes, 65_536);
        assert_eq!(bounds.max_batch_bytes, 262_144);
        assert_eq!(bounds.max_ttl_days, 60);
        assert_eq!(bounds.max_outcome_retention_days, 60);
        assert_eq!(bounds.max_requests_per_peer_per_hour, 5);
        assert_eq!(bounds.min_tombstone_retain_days, None);
        assert_eq!(
            bounds.allowed_knock_accept_from,
            vec![KnockAcceptance::Friends]
        );
        assert_eq!(bounds.max_knock_retry_after_hours, 720);

        let mut policy = SocialPolicy::default();
        policy.relay.kinds.push(kind(
            Some("extension"),
            "unknown-kind",
            RelayKindRule::PassThrough,
        ));
        let effective = effective_policy(&policy, &bounds).unwrap();
        assert_eq!(
            effective.relay.kinds[2].rule,
            RelayKindRule::Drop,
            "the default app bound must deny unlisted namespaces and kinds"
        );
        assert!(effective.relay.kinds.iter().all(|entry| {
            entry.namespace.as_deref() != Some("extension") || entry.kind != "unlisted"
        }));
        assert_eq!(effective.relay.namespaces.default_rule, RelayKindRule::Drop);

        policy.request_mode = RequestMode::Everyone;
        policy.app_bounds.allowed_request_modes = vec![RequestMode::Nobody];
        assert_eq!(
            effective_policy(&policy, &bounds).unwrap().request_mode,
            RequestMode::Nobody,
            "stored app bounds are intersected with the trusted argument"
        );
    }

    #[test]
    fn partial_policy_defaults() {
        let policy: SocialPolicy = serde_json::from_value(serde_json::json!({
            "request_mode": "nobody",
            "accept": {"shares_from": "nobody"},
            "extra": {"named": "explicit"},
            "note": {"retained": true}
        }))
        .unwrap();
        assert_eq!(policy.envelope, super::default_envelope_value());
        assert_eq!(policy.request_mode, RequestMode::Nobody);
        assert_eq!(policy.accept.shares_from, ShareAudience::Nobody);
        assert_eq!(policy.accept.rules, default_accept_rules());
        assert_eq!(policy.profile, default_profile_policy());
        assert_eq!(policy.knock, KnockSettings::default());
        assert_eq!(policy.app_bounds, PolicyBounds::default());
        let omitted_bounds: PolicyBounds = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(omitted_bounds.allowed_request_modes.is_empty());
        assert!(omitted_bounds.allowed_accept_conditions.is_empty());
        assert!(!omitted_bounds.relay_scope.friends);
        assert_eq!(
            omitted_bounds.relay_scope.groups,
            GroupIdBounds::Only { ids: vec![] }
        );
        assert_eq!(
            omitted_bounds.allowed_namespaces.default_rule,
            RelayKindRule::Drop
        );
        assert_eq!(
            omitted_bounds.allowed_kinds.default_rule,
            RelayKindRule::Drop
        );
        assert_eq!(omitted_bounds.max_item_bytes, 1);
        assert_eq!(
            policy.extra.get("named"),
            Some(&serde_json::json!("explicit"))
        );
        assert_eq!(
            policy.unknown_fields().get("note"),
            Some(&serde_json::json!({"retained": true}))
        );
        assert!(policy.validate().is_ok());
    }

    #[test]
    fn record_bags_round_trip_as_separate_objects() {
        let mut policy = SocialPolicy::default();
        policy.ext.set("namespace", serde_json::json!({"value": 1}));
        policy.extra.insert("explicit", serde_json::json!("extra"));

        let mut wire = serde_json::to_value(&policy).unwrap();
        assert_eq!(wire["ext"], serde_json::json!({"namespace": {"value": 1}}));
        assert_eq!(wire["extra"], serde_json::json!({"explicit": "extra"}));
        assert!(wire.get("explicit").is_none());

        wire["future_top_level"] = serde_json::json!({"kept": true});
        let decoded: SocialPolicy = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(
            decoded.unknown_fields().get("future_top_level"),
            Some(&serde_json::json!({"kept": true}))
        );
        assert_eq!(
            serde_json::to_value(decoded).unwrap(),
            wire,
            "explicit ext/extra objects and unknown top-level fields round-trip independently"
        );
    }

    #[test]
    fn oversized_unknown_top_level_fields_are_dropped_and_block_rewrite() {
        let mut wire = serde_json::to_value(SocialPolicy::default()).unwrap();
        wire["future_top_level"] = serde_json::json!({
            "payload": "x".repeat(MAX_EXTRA_BYTES)
        });
        let decoded: SocialPolicy = serde_json::from_value(wire).unwrap();
        assert!(decoded.unknown_fields().is_empty());
        assert!(decoded.unknown_fields().was_dropped());
        assert!(matches!(
            decoded.validate(),
            Err(PolicyValidationError::InvalidField { field, .. }) if field == "unknown_fields"
        ));
        assert!(matches!(
            effective_policy(&decoded, &PolicyBounds::default()),
            Err(PolicyValidationError::InvalidField { field, .. }) if field == "unknown_fields"
        ));
        assert!(serde_json::to_value(decoded).is_err());
    }

    #[test]
    fn oversized_explicit_record_bags_are_rejected_on_decode() {
        let large_bag = serde_json::json!({
            "payload": "x".repeat(MAX_EXTRA_BYTES)
        });
        for field in ["ext", "extra"] {
            let mut wire = serde_json::to_value(SocialPolicy::default()).unwrap();
            wire[field] = large_bag.clone();
            assert!(
                serde_json::from_value::<SocialPolicy>(wire).is_err(),
                "{field} must not be silently discarded"
            );
        }
    }

    #[test]
    fn record_bag_writes_enforce_existing_size_and_depth_limits() {
        fn nested(count: usize) -> Value {
            (0..count).fold(serde_json::json!("x"), |value, _| {
                serde_json::json!([value])
            })
        }

        let mut policy = SocialPolicy::default();
        policy.ext.set("deep", nested(MAX_EXTRA_DEPTH - 1));
        assert!(serde_json::to_value(&policy).is_ok());
        policy.ext.set("deep", nested(MAX_EXTRA_DEPTH));
        assert!(serde_json::to_value(&policy).is_err());
        assert!(policy.validate().is_err());

        policy.ext = Ext::default();
        policy
            .ext
            .set("large", serde_json::json!("x".repeat(MAX_EXTRA_BYTES)));
        assert!(serde_json::to_value(&policy).is_err());
        assert!(policy.validate().is_err());

        policy.ext = Ext::default();
        policy
            .extra
            .insert("large", serde_json::json!("x".repeat(MAX_EXTRA_BYTES)));
        assert!(serde_json::to_value(&policy).is_err());
        assert!(policy.validate().is_err());

        policy.extra = Extra::default();
        policy
            .unknown_fields
            .insert("large", serde_json::json!("x".repeat(MAX_EXTRA_BYTES)));
        assert!(serde_json::to_value(&policy).is_err());
        assert!(policy.validate().is_err());
    }

    #[test]
    fn reject_invalid_numbers() {
        let mut policy = SocialPolicy::default();
        for value in [65_536, 65_537] {
            policy.relay.max_item_bytes = value;
            assert_eq!(policy.validate().is_ok(), value == 65_536);
        }
        policy.relay.max_item_bytes = 65_536;
        for value in [262_144, 262_145] {
            policy.relay.max_batch_bytes = value;
            assert_eq!(policy.validate().is_ok(), value == 262_144);
        }
        policy.relay.max_batch_bytes = 262_144;
        for value in [1, 60, 0, 61] {
            policy.relay.ttl_days = value;
            assert_eq!(policy.validate().is_ok(), value == 1 || value == 60);
        }
        policy.relay.ttl_days = 60;
        for value in [1, 720, 0, 721] {
            policy.knock.retry_after_hours = value;
            assert_eq!(policy.validate().is_ok(), value == 1 || value == 720);
        }
        policy.knock.retry_after_hours = 24;
        for value in [1, 5, 0, 6] {
            policy.limits.requests_per_peer_per_hour = value;
            assert_eq!(policy.validate().is_ok(), (1..=5).contains(&value));
        }
        policy.limits.requests_per_peer_per_hour = 5;
        policy.limits.max_pending_per_peer = 2;
        assert!(policy.validate().is_err());
        policy.limits.max_pending_per_peer = 1;
        policy.tombstones.retain_days = None;
        assert!(policy.validate().is_ok());

        policy.envelope.v = SOCIAL_POLICY_V + 1;
        assert_eq!(
            policy.validate(),
            Err(PolicyValidationError::UnsupportedVersion {
                found: SOCIAL_POLICY_V + 1,
                maximum: SOCIAL_POLICY_V,
            })
        );
        policy.envelope.v = SOCIAL_POLICY_V;
        policy.envelope.rev = 9_007_199_254_740_992;
        assert!(policy.validate().is_err());
    }

    #[test]
    fn reject_invalid_rules() {
        let mut policy = SocialPolicy::default();
        policy.accept.rules =
            vec![rule(AcceptCondition::IsFriend {}, AcceptAction::Accept); MAX_ACCEPT_RULES];
        assert!(policy.validate().is_ok());
        policy
            .accept
            .rules
            .push(rule(AcceptCondition::IsFriend {}, AcceptAction::Accept));
        assert!(policy.validate().is_err());

        policy.accept.rules = vec![rule(
            AcceptCondition::VouchedBy {
                source: String::new(),
            },
            AcceptAction::Accept,
        )];
        assert!(policy.validate().is_err());
        policy.accept.rules = vec![rule(
            AcceptCondition::HasAccessElsewhere {
                service: String::new(),
                min_role: Role::Member,
            },
            AcceptAction::Accept,
        )];
        assert!(policy.validate().is_err());

        policy.accept.rules = default_accept_rules().into();
        policy.relay.scope = RelayScope::Groups {
            ids: vec![String::new()],
        };
        assert!(policy.validate().is_err());
        policy.relay.scope = RelayScope::Groups { ids: vec![] };
        assert!(policy.validate().is_err());
    }

    #[test]
    fn reject_duplicate_overrides() {
        let mut policy = SocialPolicy::default();
        policy.relay.kinds = vec![
            kind(None, "friend-request", RelayKindRule::PassThrough),
            kind(None, "friend-request", RelayKindRule::Drop),
        ];
        assert!(policy.validate().is_err());

        let mut bounds = PolicyBounds::default();
        bounds.allowed_kinds.overrides = policy.relay.kinds.clone();
        assert!(validate_bounds(&bounds).is_err());
    }

    #[test]
    fn reject_unknown_authorization() {
        assert!(
            serde_json::from_value::<AcceptRule>(serde_json::json!({
                "when": {"type": "future_authorization"},
                "then": "accept"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<AcceptRule>(serde_json::json!({
                "when": {"type": "is_friend"},
                "then": "authorize"
            }))
            .is_err()
        );
        let mut policy = SocialPolicy::default();
        policy.request_mode = RequestMode::Nobody;
        assert_eq!(
            effective_policy(&policy, &PolicyBounds::default())
                .unwrap()
                .request_mode,
            RequestMode::Nobody
        );
    }

    #[test]
    fn groups_any_and_only() {
        let mut policy = SocialPolicy::default();
        policy.relay.scope = RelayScope::Groups {
            ids: vec!["home".into(), "work".into()],
        };
        let any = effective_policy(&policy, &PolicyBounds::default()).unwrap();
        assert_eq!(
            any.relay.scope,
            RelayScope::Groups {
                ids: vec!["home".into(), "work".into()]
            }
        );

        let mut bounds = PolicyBounds::default();
        bounds.relay_scope.groups = GroupIdBounds::Only {
            ids: vec!["home".into()],
        };
        let only = effective_policy(&policy, &bounds).unwrap();
        assert_eq!(
            only.relay.scope,
            RelayScope::Groups {
                ids: vec!["home".into()]
            }
        );
        assert_eq!(only.trace[0].field, "relay.scope.ids");
        assert_eq!(only.trace[0].effective_value, serde_json::json!(["home"]));
    }

    #[test]
    fn drop_wins() {
        let mut policy = SocialPolicy::default();
        policy.relay.namespaces.default_rule = RelayKindRule::PassThrough;
        policy
            .relay
            .namespaces
            .overrides
            .insert("music".into(), RelayKindRule::PassThrough);
        policy.relay.kinds = vec![kind(Some("music"), "track", RelayKindRule::PassThrough)];

        let mut bounds = PolicyBounds::default();
        bounds.allowed_namespaces.default_rule = RelayKindRule::PassThrough;
        bounds
            .allowed_namespaces
            .overrides
            .insert("music".into(), RelayKindRule::Drop);
        bounds.allowed_kinds.default_rule = RelayKindRule::PassThrough;
        bounds.allowed_kinds.overrides =
            vec![kind(Some("music"), "track", RelayKindRule::PassThrough)];
        policy.app_bounds = bounds.clone();
        bounds.allowed_kinds.overrides[0].rule = RelayKindRule::Drop;

        let effective = effective_policy(&policy, &bounds).unwrap();
        assert_eq!(
            effective.relay.namespaces.overrides.get("music"),
            Some(&RelayKindRule::Drop)
        );
        assert_eq!(effective.relay.kinds[0].rule, RelayKindRule::Drop);

        let mut permissive_bounds = PolicyBounds::default();
        permissive_bounds.allowed_namespaces.default_rule = RelayKindRule::PassThrough;
        permissive_bounds
            .allowed_namespaces
            .overrides
            .insert("music".into(), RelayKindRule::PassThrough);
        permissive_bounds.allowed_kinds.default_rule = RelayKindRule::PassThrough;
        permissive_bounds.allowed_kinds.overrides =
            vec![kind(Some("music"), "track", RelayKindRule::PassThrough)];
        policy.app_bounds = permissive_bounds.clone();
        policy
            .relay
            .namespaces
            .overrides
            .insert("music".into(), RelayKindRule::Drop);
        let user_namespace_drop = effective_policy(&policy, &permissive_bounds).unwrap();
        assert_eq!(
            user_namespace_drop.relay.namespaces.overrides.get("music"),
            Some(&RelayKindRule::Drop)
        );
        assert_eq!(user_namespace_drop.relay.kinds[0].rule, RelayKindRule::Drop);

        policy
            .relay
            .namespaces
            .overrides
            .insert("music".into(), RelayKindRule::PassThrough);
        policy.relay.kinds[0].rule = RelayKindRule::Drop;
        let user_kind_drop = effective_policy(&policy, &permissive_bounds).unwrap();
        assert_eq!(
            user_kind_drop.relay.namespaces.overrides.get("music"),
            Some(&RelayKindRule::PassThrough)
        );
        assert_eq!(user_kind_drop.relay.kinds[0].rule, RelayKindRule::Drop);
    }

    #[test]
    fn kind_default_drop_blocks_unknown_namespaced_kinds() {
        let mut policy = SocialPolicy::default();
        policy.relay.namespaces.default_rule = RelayKindRule::PassThrough;
        policy
            .relay
            .namespaces
            .overrides
            .insert("music".into(), RelayKindRule::PassThrough);

        let mut bounds = PolicyBounds::default();
        bounds.allowed_namespaces.default_rule = RelayKindRule::PassThrough;
        bounds
            .allowed_namespaces
            .overrides
            .insert("music".into(), RelayKindRule::PassThrough);
        policy.app_bounds = bounds.clone();

        let projected = effective_policy(&policy, &bounds).unwrap();
        assert_eq!(projected.relay.namespaces.default_rule, RelayKindRule::Drop);
        assert_eq!(
            projected.relay.namespaces.overrides.get("music"),
            Some(&RelayKindRule::Drop)
        );
        assert!(
            !projected
                .relay
                .kinds
                .iter()
                .any(|rule| rule.namespace.as_deref() == Some("music"))
        );

        bounds.allowed_kinds.overrides.push(kind(
            Some("music"),
            "track",
            RelayKindRule::PassThrough,
        ));
        policy.app_bounds = bounds.clone();
        policy
            .relay
            .kinds
            .push(kind(Some("music"), "track", RelayKindRule::PassThrough));
        let error = effective_policy(&policy, &bounds).unwrap_err();
        assert!(matches!(
            error,
            PolicyValidationError::InvalidField { ref field, ref reason }
                if field == "relay.kinds" && reason.contains("cannot be represented")
        ));
    }

    #[test]
    fn trace_original_rule_indices() {
        let mut policy = SocialPolicy::default();
        policy.accept.rules = vec![
            rule(AcceptCondition::ValidInviteCode {}, AcceptAction::Ignore),
            rule(AcceptCondition::IsFriend {}, AcceptAction::Accept),
        ];
        let mut bounds = PolicyBounds::default();
        bounds.allowed_accept_conditions = vec![AcceptConditionKind::IsFriend];
        bounds.accept_minimum_action = AcceptAction::Reject;

        let effective = effective_policy(&policy, &bounds).unwrap();
        assert_eq!(effective.accept.rules.len(), 1);
        assert_eq!(effective.accept.rules[0].r#then, AcceptAction::Reject);
        assert!(effective.trace.len() >= 2);
        assert_eq!(
            serde_json::to_value(&effective.trace[..2]).unwrap(),
            serde_json::json!([
                {
                    "field": "accept.rules[0]",
                    "user_rule_index": 0,
                    "app_bound": "app_bounds.allowed_accept_conditions",
                    "effective_value": null
                },
                {
                    "field": "accept.rules[1].then",
                    "user_rule_index": 1,
                    "app_bound": "app_bounds.accept_minimum_action",
                    "effective_value": "reject"
                }
            ])
        );
        let entry = &effective.trace[1];
        assert_eq!(entry.field, "accept.rules[1].then");
        assert_eq!(entry.user_rule_index, Some(1));
        assert_eq!(entry.app_bound, "app_bounds.accept_minimum_action");
        assert_eq!(entry.effective_value, serde_json::json!("reject"));
    }

    #[test]
    fn inputs_are_unchanged() {
        let mut policy = SocialPolicy::default();
        policy.accept.rules = vec![
            rule(AcceptCondition::IsFriend {}, AcceptAction::Accept),
            rule(AcceptCondition::KnownIdentity {}, AcceptAction::Ignore),
        ];
        policy.relay.scope = RelayScope::Groups {
            ids: vec!["home".into(), "work".into()],
        };
        let mut bounds = PolicyBounds::default();
        bounds.allowed_accept_conditions = vec![AcceptConditionKind::IsFriend];
        bounds.accept_minimum_action = AcceptAction::Pending;
        bounds.relay_scope.groups = GroupIdBounds::Only {
            ids: vec!["home".into()],
        };
        let original_policy = policy.clone();
        let original_bounds = bounds.clone();

        let result = effective_policy(&policy, &bounds).unwrap();

        assert_eq!(policy, original_policy);
        assert_eq!(bounds, original_bounds);
        assert_eq!(
            result.relay.scope,
            RelayScope::Groups {
                ids: vec!["home".into()]
            }
        );
        assert_eq!(result.accept.rules[0].r#then, AcceptAction::Pending);
        assert_eq!(result.accept.rules.len(), 1);
    }

    #[test]
    fn tombstone_none_bound_is_indefinite() {
        let mut policy = SocialPolicy::default();
        policy.tombstones.retain_days = Some(30);
        policy.app_bounds.min_tombstone_retain_days = Some(90);
        let mut bounds = PolicyBounds::default();
        bounds.min_tombstone_retain_days = Some(60);
        let finite = effective_policy(&policy, &bounds).unwrap();
        assert_eq!(finite.tombstones.retain_days, Some(90));
        assert_eq!(
            finite
                .trace
                .iter()
                .find(|entry| entry.field == "tombstones.retain_days")
                .unwrap()
                .effective_value,
            serde_json::json!(90)
        );

        policy.app_bounds.min_tombstone_retain_days = None;
        let stored_none = effective_policy(&policy, &bounds).unwrap();
        assert_eq!(stored_none.tombstones.retain_days, None);
        assert_eq!(
            stored_none
                .trace
                .iter()
                .find(|entry| entry.field == "tombstones.retain_days")
                .unwrap()
                .effective_value,
            Value::Null
        );

        policy.app_bounds.min_tombstone_retain_days = Some(90);
        bounds.min_tombstone_retain_days = None;
        let argument_none = effective_policy(&policy, &bounds).unwrap();
        assert_eq!(argument_none.tombstones.retain_days, None);
        assert_eq!(
            argument_none
                .trace
                .iter()
                .find(|entry| entry.field == "tombstones.retain_days")
                .unwrap()
                .effective_value,
            Value::Null
        );

        policy.tombstones.retain_days = None;
        bounds.min_tombstone_retain_days = Some(60);
        let user_indefinite = effective_policy(&policy, &bounds).unwrap();
        assert_eq!(user_indefinite.tombstones.retain_days, None);
    }
}
