//! deterministic social policy defaults, validation, and app-bound projection.
//!
//! this module is pure: it does not read storage, the clock, or app state.

use std::collections::{BTreeMap, BTreeSet};

use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

use crate::record::{Envelope, Ext, Extra, MAX_EXTRA_BYTES, MAX_EXTRA_DEPTH};

use super::profile::profile::{
    default_profile_policy, evaluate_profile_disclosure, ProfileAudience, ProfileAudienceFacts,
    ProfileField, ProfilePolicy, ProfileRules,
};
use super::{
    default_accept_rules, AcceptAction, AcceptCondition, AcceptRule, AuthorizationPolicy,
    MAX_ACCEPT_RULES,
};

#[macro_use]
mod shape;
mod body;
mod bounds;
mod codec;
mod effective;
mod relay;
mod validation;
use body::default_request_mode;
use bounds::intersect_bounds;
pub use effective::effective_policy;
use relay::{apply_relay_rules, stricter_rule};
use validation::{invalid, validate_bounds};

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
                ProfileField::Ext(
                    super::profile::profile::PROFILE_PRESENTATION_NAMESPACE.to_owned(),
                ),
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
    pub profile_rules: ProfileRules,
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
                ProfileField::Ext(
                    super::profile::profile::PROFILE_PRESENTATION_NAMESPACE.to_owned(),
                ),
            ],
            profile_rules: ProfileRules::default(),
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

define_policy_shapes! {
    #[serde(default = "default_request_mode")]
    request_mode: RequestMode,
    #[serde(default)]
    accept: AcceptSettings,
    #[serde(default = "default_profile_policy")]
    profile: ProfilePolicy,
    #[serde(default)]
    profile_rules: ProfileRules,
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
    #[serde(default)]
    apps: AuthorizationPolicy,
    #[serde(default = "default_policy_bounds")]
    app_bounds: PolicyBounds,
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

impl SocialPolicy {
    /// returns unknown top-level wire fields and their drop status.
    pub fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }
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
            profile_rules: ProfileRules::default(),
            relay: RelayPolicy::default(),
            limits: AbuseLimits::default(),
            blocked: BlockedHandling::default(),
            tombstones: TombstonePolicy::default(),
            knock: KnockSettings::default(),
            apps: AuthorizationPolicy::default(),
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
    pub profile_rules: ProfileRules,
    pub relay: RelayPolicy,
    pub limits: AbuseLimits,
    pub blocked: BlockedHandling,
    pub tombstones: TombstonePolicy,
    pub knock: KnockSettings,
    pub apps: AuthorizationPolicy,
    pub trace: PolicyTrace,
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

#[cfg(test)]
mod tests;
