//! the non-social rest of the `snapshot` reply and the bridge reads beside it: outbox and share
//! counts, sealed threads, findings, settings and their locks, relay connections, the erase
//! report, the device snapshot and link view, the queued group invite and the `limit_reached`
//! fields of a bridge error, and `BridgeSnapshot`, the whole `snapshot` reply.

use std::collections::{BTreeMap, HashMap};

use serde::Serialize;
use zod_gen::{
    zod_array, zod_boolean, zod_nullable, zod_number, zod_object, zod_string, ZodGenerator,
    ZodSchema,
};
use zod_gen_derive::ZodSchema;

use super::{chat::BridgeChatThread, BridgeAccess, BridgeRegisteredApp};
use crate::{
    devices::{
        link::{
            ExistingDevicePhase, ExistingDeviceState, LinkFailure, LinkOffer, LinkStage, LinkState,
        },
        BackupKeyEntry, DeviceEntry, DeviceOp, DeviceOpStatement, DeviceSet, RejectedDeviceOp,
    },
    friend::FriendEdge,
    identity::{PeerKey, Signature},
    inbox::read_model::InboxCounts,
    peer::{
        core::BridgeDeviceSnapshot, AvatarView, EraseReport, EraseRetract, FriendHostedApp,
        KnockAudience, OutboxCounts, OutboxItem, OutboxPage, OutboxStatus, PeerFinding,
        PeerGroupsSnapshot, PeerProfile, PeerSettings, RelayUse, SealStatus, SealedThread,
        SettingLock, SettingName, ShareCounts, TransportStatus, VersionNotice,
    },
    social::{
        LimitReached, OutboundRequest, PendingRequest, PresenceAudience, ProfileStatus,
        Reachability, SocialLimitName, SocialLimits, UnixMillis,
    },
};

/// the `snapshot` reply. fields follow the ts `baseSnapshot` order, then the profile fields, so
/// the generated schema reports the same first issue; the reply itself is a sorted JSON object.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeSnapshot {
    pub(crate) key: PeerKey,
    #[serde(rename = "deviceKey")]
    pub(crate) device_key: PeerKey,
    pub(crate) connection: TransportStatus,
    pub(crate) name: String,
    pub(crate) edges: SocialRecords<FriendEdge>,
    #[serde(rename = "pendingRequests")]
    pub(crate) pending_requests: SocialRecords<PendingRequest>,
    #[serde(rename = "outboundRequests")]
    pub(crate) outbound_requests: SocialRecords<OutboundRequest>,
    /// sorted by canonical key text.
    pub(crate) online: Vec<PeerKey>,
    pub(crate) audience: PresenceAudience,
    pub(crate) reachability: Reachability,
    pub(crate) settings: PeerSettings,
    pub(crate) access: BridgeAccess,
    /// restored friends and joined apps still waiting for their own confirmation; absent while
    /// none wait. never part of `edges` or `access.joinedApps`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) waiting: Option<BridgeWaiting>,
    /// apps explicitly attached to this local bridge for the active peer.
    #[serde(rename = "localAppHosts", skip_serializing_if = "Option::is_none")]
    pub(crate) local_app_hosts: Option<Vec<String>>,
    pub(crate) limits: SocialLimits,
    pub(crate) outbox: OutboxCounts,
    pub(crate) inbox: InboxCounts,
    pub(crate) shares: ShareCounts,
    pub(crate) findings: Vec<PeerFinding>,
    pub(crate) groups: PeerGroupsSnapshot,
    pub(crate) chat: Vec<BridgeChatThread>,
    #[serde(rename = "sealStatus")]
    pub(crate) seal_status: SealStatus,
    pub(crate) sealed: Vec<SealedThread>,
    /// group pictures by hash; absent while this peer holds no group with a picture.
    #[serde(rename = "groupAvatars", skip_serializing_if = "HashMap::is_empty")]
    pub(crate) group_avatars: HashMap<String, AvatarView>,
    #[serde(rename = "appVisibility")]
    pub(crate) app_visibility: bool,
    pub(crate) reactions: bool,
    #[serde(rename = "deviceOps")]
    pub(crate) device_ops: bool,
    #[serde(rename = "deviceLink")]
    pub(crate) device_link: bool,
    pub(crate) wipe: bool,
    /// absent while devices are not configured.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) devices: Option<BridgeDeviceSnapshot>,
    #[serde(rename = "registeredApps")]
    pub(crate) registered_apps: Vec<BridgeRegisteredApp>,
    /// the friends who said they know each pending request's sender; absent while none did.
    #[serde(rename = "mutualFriends", skip_serializing_if = "HashMap::is_empty")]
    pub(crate) mutual_friends: HashMap<String, Vec<PeerKey>>,
    pub(crate) profile: PeerProfile,
    pub(crate) avatars: PeerMap<AvatarView>,
    #[serde(rename = "friendProfileExt")]
    pub(crate) friend_profile_ext: FriendProfileExt,
    #[serde(rename = "friendHostedApps", skip_serializing_if = "Option::is_none")]
    pub(crate) friend_hosted_apps: Option<PeerMap<Vec<FriendHostedApp>>>,
    #[serde(rename = "friendStatus")]
    pub(crate) friend_status: PeerMap<ProfileStatus>,
    #[serde(rename = "versionNotices")]
    pub(crate) version_notices: PeerMap<VersionNotice>,
}

/// `snapshot.waiting`: the waiting friends by key and the waiting joined apps.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeWaiting {
    pub(crate) friends: Vec<PeerKey>,
    pub(crate) apps: Vec<crate::peer::JoinedApp>,
}

/// social records the ts social codecs decode (and own the peer-key policy and error text of),
/// so their schema stays an array of unknown rows.
#[derive(Serialize)]
#[serde(transparent)]
pub(crate) struct SocialRecords<T>(pub(crate) Vec<T>);

impl<T> ZodSchema for SocialRecords<T> {
    fn zod_schema() -> String {
        zod_array("z.unknown()")
    }
}

/// a map keyed by peer key; zod_gen only maps `String` keys.
#[derive(Serialize)]
#[serde(transparent)]
pub(crate) struct PeerMap<T>(pub(crate) HashMap<PeerKey, T>);

impl<T: ZodSchema> ZodSchema for PeerMap<T> {
    fn zod_schema() -> String {
        format!("z.record({}, {})", PeerKey::zod_schema(), T::zod_schema())
    }
}

/// each friend's profile extension versions by app; zod_gen has no `BTreeMap` or `u64` key map.
#[derive(Serialize)]
#[serde(transparent)]
pub(crate) struct FriendProfileExt(pub(crate) HashMap<PeerKey, BTreeMap<String, u64>>);

impl ZodSchema for FriendProfileExt {
    fn zod_schema() -> String {
        let versions = format!("z.record({}, {})", zod_string(), u64::zod_schema());
        format!("z.record({}, {versions})", PeerKey::zod_schema())
    }
}

// a custom `Serialize`: every limit by its camelCase name, as a count.
impl ZodSchema for SocialLimits {
    fn zod_schema() -> String {
        let count = zod_count();
        let fields: Vec<(&str, &str)> = SocialLimitName::ALL
            .into_iter()
            .map(|name| (name.as_str(), count.as_str()))
            .collect();
        zod_object(&fields)
    }
}

/// `deviceLinkRead` and `linkNewDevice`: the running ceremony and its four words once known.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeDeviceLink {
    id: String,
    state: ExistingDeviceState,
    words: Option<Vec<String>>,
}

impl BridgeDeviceLink {
    pub(crate) fn new(
        id: &str,
        state: ExistingDeviceState,
        words: Option<[&'static str; 4]>,
    ) -> Self {
        Self {
            id: id.to_owned(),
            state,
            words: words.map(|words| words.iter().map(|word| (*word).to_owned()).collect()),
        }
    }
}

/// `groupInvite` when the invite waits in the outbox; a sent invite answers the bare id.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeQueuedInvite {
    value: String,
    queued: bool,
}

impl BridgeQueuedInvite {
    pub(crate) fn new(id: String) -> Self {
        Self {
            value: id,
            queued: true,
        }
    }
}

// `usize` has no zod_gen impl; counts are nonnegative integers on the wire.
fn zod_count() -> String {
    format!("{}.int().nonnegative()", zod_number())
}

impl ZodSchema for OutboxCounts {
    fn zod_schema() -> String {
        zod_object(&[("pending", &zod_count()), ("failed", &zod_count())])
    }
}

impl ZodSchema for ShareCounts {
    fn zod_schema() -> String {
        zod_object(&[("total", &zod_count()), ("unread", &zod_count())])
    }
}

// `code` is a `&'static str` and `count` a `usize`; neither has a zod_gen impl.
impl ZodSchema for PeerFinding {
    fn zod_schema() -> String {
        zod_object(&[
            ("code", zod_string()),
            ("detail", zod_string()),
            ("count", &zod_nullable(&zod_count())),
        ])
    }
}

// `outcome` is `retracted` or a backup reason code, a `&'static str`.
impl ZodSchema for EraseRetract {
    fn zod_schema() -> String {
        zod_object(&[("hub", &PeerKey::zod_schema()), ("outcome", zod_string())])
    }
}

// the derive does not take generics.
impl<T: ZodSchema> ZodSchema for SettingLock<T> {
    fn zod_schema() -> String {
        zod_object(&[("value", &T::zod_schema()), ("reason", zod_string())])
    }
}

impl ZodSchema for Signature {
    fn zod_schema() -> String {
        zod_object(&[("suite", zod_string()), ("value", zod_string())])
    }
}

// `rules` is a `u16`; a kind or field from newer rules passes through unchanged.
impl ZodSchema for DeviceOpStatement {
    fn zod_schema() -> String {
        let fields = zod_object(&[
            ("identity", &PeerKey::zod_schema()),
            ("kind", zod_string()),
            ("key", &PeerKey::zod_schema()),
            ("by", &PeerKey::zod_schema()),
            ("deps", &zod_array(zod_string())),
            ("at", &UnixMillis::zod_schema()),
            ("rules", &zod_nullable(&zod_count())),
        ]);
        format!("{fields}.catchall(z.unknown())")
    }
}

impl ZodSchema for DeviceOp {
    fn zod_schema() -> String {
        zod_object(&[
            ("id", zod_string()),
            ("statement", &DeviceOpStatement::zod_schema()),
            ("signature", &Signature::zod_schema()),
            ("accepted", &zod_nullable(&Signature::zod_schema())),
        ])
    }
}

// `rules` is a `u16`.
impl ZodSchema for DeviceSet {
    fn zod_schema() -> String {
        zod_object(&[
            ("identity", &PeerKey::zod_schema()),
            ("rules", &zod_count()),
            ("retired", zod_boolean()),
            ("devices", &zod_array(&DeviceEntry::zod_schema())),
            // omitted from the wire when empty, never null.
            (
                "backup",
                &format!("{}.optional()", zod_array(&BackupKeyEntry::zod_schema())),
            ),
            ("heads", &zod_array(zod_string())),
            ("rejected", &zod_array(&RejectedDeviceOp::zod_schema())),
            ("degraded", &zod_array(zod_string())),
        ])
    }
}

// `v` is a `u8`.
impl ZodSchema for LinkOffer {
    fn zod_schema() -> String {
        zod_object(&[
            ("v", &zod_count()),
            ("key", &PeerKey::zod_schema()),
            ("nonce", zod_string()),
            ("expiresAt", &UnixMillis::zod_schema()),
            ("dial", &zod_array(zod_string())),
        ])
    }
}

// the derive does not take generics.
impl<P: ZodSchema> ZodSchema for LinkState<P> {
    fn zod_schema() -> String {
        zod_object(&[
            ("phase", &P::zod_schema()),
            ("offer", &LinkOffer::zod_schema()),
            ("peer", &zod_nullable(&PeerKey::zod_schema())),
            ("identity", &zod_nullable(&PeerKey::zod_schema())),
            ("existingKey", &zod_nullable(&PeerKey::zod_schema())),
            ("local", &zod_nullable(zod_boolean())),
            ("remote", &zod_nullable(zod_boolean())),
            ("deadline", &zod_nullable(&UnixMillis::zod_schema())),
            ("stage", &zod_nullable(&LinkStage::zod_schema())),
            ("reason", &zod_nullable(&LinkFailure::zod_schema())),
        ])
    }
}

// not serialized itself: a `limit_reached` bridge error carries these three fields beside its code.
impl ZodSchema for LimitReached {
    fn zod_schema() -> String {
        zod_object(&[
            ("limit", &SocialLimitName::zod_schema()),
            ("max", &zod_count()),
            ("current", &zod_count()),
        ])
    }
}

pub(crate) fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<OutboxStatus>("OutboxStatus");
    generator.add_schema::<OutboxItem>("OutboxItem");
    generator.add_schema::<OutboxPage>("OutboxPage");
    generator.add_schema::<OutboxCounts>("OutboxCounts");
    generator.add_schema::<BridgeQueuedInvite>("BridgeQueuedInvite");
    generator.add_schema::<ShareCounts>("ShareCounts");
    generator.add_schema::<SealStatus>("SealStatus");
    generator.add_schema::<SealedThread>("SealedThread");
    generator.add_schema::<PeerFinding>("PeerFinding");
    generator.add_schema::<SettingName>("SettingName");
    generator.add_schema::<KnockAudience>("KnockAudience");
    generator.add_schema::<PeerSettings>("PeerSettings");
    generator.add_schema::<RelayUse>("RelayUse");
    generator.add_schema::<EraseReport>("EraseReport");
    generator.add_schema::<DeviceSet>("DeviceSet");
    generator.add_schema::<BridgeDeviceSnapshot>("BridgeDeviceSnapshot");
    generator.add_schema::<ExistingDevicePhase>("ExistingDevicePhase");
    generator.add_schema::<BridgeDeviceLink>("BridgeDeviceLink");
    generator.add_schema::<SocialLimitName>("SocialLimitName");
    generator.add_schema::<LimitReached>("LimitReached");
    generator.add_schema::<SocialLimits>("SocialLimits");
    generator.add_schema::<BridgeWaiting>("BridgeWaiting");
    generator.add_schema::<BridgeSnapshot>("BridgeSnapshot");
}

#[cfg(test)]
mod tests {
    use serde::Serialize;
    use serde_json::{json, Value};

    use super::*;
    use crate::{
        devices::link::existing_device_state,
        devices::{DeviceStatus, DeviceSuspensionReason, OpRejection},
        peer::{EraseOutcome, EraseRecipient, RelayUse, RequestsAnswer, SealedState, SettingLocks},
        relay::{RelayHoldFor, RelayPolicy},
        social::{PresenceAudience, Reachability},
    };

    fn key() -> PeerKey {
        PeerKey::parse(&format!("ed25519-v1:{}", "ab".repeat(32))).unwrap()
    }

    fn at(millis: i64) -> UnixMillis {
        UnixMillis::new(millis).unwrap()
    }

    fn names<T: Serialize>(values: &[T]) -> Vec<Value> {
        values
            .iter()
            .map(|value| serde_json::to_value(value).unwrap())
            .collect()
    }

    // the per-variant renames replace container `rename_all`s; these are the strings those sent.
    #[test]
    fn enums_keep_their_bridge_names() {
        use crate::devices::DeviceOpKind as K;
        use ExistingDevicePhase as P;
        use LinkFailure as F;
        use OpRejection as R;
        let cases: Vec<(Vec<Value>, Value)> = vec![
            (
                names(&[
                    OutboxStatus::Pending,
                    OutboxStatus::Waiting,
                    OutboxStatus::Delivered,
                    OutboxStatus::Failed,
                    OutboxStatus::Cancelled,
                ]),
                json!(["pending", "waiting", "delivered", "failed", "cancelled"]),
            ),
            (
                names(&[
                    SealStatus::Ready,
                    SealStatus::Loading,
                    SealStatus::Unavailable,
                ]),
                json!(["ready", "loading", "unavailable"]),
            ),
            (
                names(&[
                    SealedState::Ready,
                    SealedState::WaitingForDevice,
                    SealedState::CatchingUp,
                    SealedState::Removed,
                    SealedState::UnsupportedSuite,
                ]),
                json!([
                    "ready",
                    "waiting_for_device",
                    "catching_up",
                    "removed",
                    "unsupported_suite"
                ]),
            ),
            (
                names(&[RequestsAnswer::Allowed, RequestsAnswer::NotAllowed]),
                json!(["allowed", "not_allowed"]),
            ),
            (
                names(&[
                    SettingName::Presence,
                    SettingName::Requests,
                    SettingName::Reachability,
                    SettingName::Knocks,
                ]),
                json!(["presence", "requests", "reachability", "knocks"]),
            ),
            (
                names(&[KnockAudience::Friends, KnockAudience::Off]),
                json!(["friends", "off"]),
            ),
            (
                names(&[
                    PresenceAudience::Friends,
                    PresenceAudience::Everyone,
                    PresenceAudience::Nobody,
                ]),
                json!(["friends", "everyone", "nobody"]),
            ),
            (
                names(&[
                    Reachability::Open,
                    Reachability::Friends,
                    Reachability::Nobody,
                ]),
                json!(["open", "friends", "nobody"]),
            ),
            (
                names(&[RelayUse::Use, RelayUse::Off]),
                json!(["use", "off"]),
            ),
            (
                names(&[RelayHoldFor::Friends, RelayHoldFor::Nobody]),
                json!(["friends", "nobody"]),
            ),
            (
                names(&[
                    EraseRecipient::Device,
                    EraseRecipient::Relay,
                    EraseRecipient::Friend,
                ]),
                json!(["device", "relay", "friend"]),
            ),
            (
                names(&[
                    EraseOutcome::Sent,
                    EraseOutcome::Unreachable,
                    EraseOutcome::TimedOut,
                    EraseOutcome::Failed,
                ]),
                json!(["sent", "unreachable", "timed_out", "failed"]),
            ),
            (
                names(&[
                    K::Genesis,
                    K::AddKey,
                    K::RemoveKey,
                    K::RestoreKey,
                    K::IdentityRetired,
                ]),
                json!([
                    "genesis",
                    "add_key",
                    "remove_key",
                    "restore_key",
                    "identity_retired"
                ]),
            ),
            (
                names(&[
                    DeviceStatus::Active,
                    DeviceStatus::Suspended,
                    DeviceStatus::Removed,
                ]),
                json!(["active", "suspended", "removed"]),
            ),
            (
                names(&[
                    DeviceSuspensionReason::Dispute,
                    DeviceSuspensionReason::UnvouchedAdd,
                ]),
                json!(["dispute", "unvouched_add"]),
            ),
            (
                names(&[
                    R::BadSignature,
                    R::BadAcceptance,
                    R::UnknownDependency,
                    R::SignerNotActive,
                    R::WrongIdentity,
                    R::KeyAlreadyKnown,
                    R::WouldLeaveNoDevices,
                    R::Malformed,
                ]),
                json!([
                    "bad_signature",
                    "bad_acceptance",
                    "unknown_dependency",
                    "signer_not_active",
                    "wrong_identity",
                    "key_already_known",
                    "would_leave_no_devices",
                    "malformed"
                ]),
            ),
            (
                names(&[
                    P::Scanning,
                    P::Dialing,
                    P::ComparingCode,
                    P::Approving,
                    P::Sending,
                    P::Done,
                    P::Failed,
                ]),
                json!([
                    "scanning",
                    "dialing",
                    "comparing_code",
                    "approving",
                    "sending",
                    "done",
                    "failed"
                ]),
            ),
            (
                names(&[
                    LinkStage::Accepted,
                    LinkStage::Verify,
                    LinkStage::Result,
                    LinkStage::Install,
                ]),
                json!(["accepted", "verify", "result", "install"]),
            ),
            (
                names(&[
                    F::Expired,
                    F::WrongCode,
                    F::Refused,
                    F::Unreachable,
                    F::Timeout,
                    F::BadOffer,
                    F::Unsupported,
                    F::Unauthorized,
                    F::TooLarge,
                ]),
                json!([
                    "expired",
                    "wrong_code",
                    "refused",
                    "unreachable",
                    "timeout",
                    "bad_offer",
                    "unsupported",
                    "unauthorized",
                    "too_large"
                ]),
            ),
        ];
        for (sent, expected) in cases {
            assert_eq!(Value::Array(sent), expected);
        }
    }

    #[test]
    fn social_limit_names_are_their_camel_case_names() {
        for limit in SocialLimitName::ALL {
            assert_eq!(serde_json::to_value(limit).unwrap(), json!(limit.as_str()));
        }
    }

    #[test]
    fn social_limits_match_their_hand_written_schema() {
        let limits = SocialLimits::default();
        let sent = serde_json::to_value(limits).unwrap();
        let sent = sent.as_object().unwrap();
        assert_eq!(sent.len(), SocialLimitName::ALL.len());
        for limit in SocialLimitName::ALL {
            assert_eq!(sent[limit.as_str()], json!(limits.get(limit)));
        }
        let schema = SocialLimits::zod_schema();
        for limit in SocialLimitName::ALL {
            assert!(schema.contains(&format!(
                "{}: z.number().int().nonnegative()",
                limit.as_str()
            )));
        }
    }

    #[test]
    fn snapshot_maps_keep_their_peer_key_text() {
        let avatar = AvatarView {
            avatar: None,
            avatar_pending: true,
        };
        let avatars = PeerMap(HashMap::from([(key(), avatar)]));
        assert_eq!(
            serde_json::to_value(avatars).unwrap(),
            json!({ key().canonical_text().unwrap(): { "avatarPending": true } })
        );
        let ext = FriendProfileExt(HashMap::from([(
            key(),
            BTreeMap::from([("app".into(), 2)]),
        )]));
        assert_eq!(
            serde_json::to_value(ext).unwrap(),
            json!({ key().canonical_text().unwrap(): { "app": 2 } })
        );
        assert_eq!(
            serde_json::to_value(SocialRecords(vec![1, 2])).unwrap(),
            json!([1, 2])
        );
    }

    #[test]
    fn structs_keep_their_bridge_shapes() {
        let item = OutboxItem {
            id: "o".into(),
            kind: "k".into(),
            target: key(),
            payload_ref: "p".into(),
            first_sent_at: at(1),
            attempts: 0,
            max_attempts: 3,
            next_attempt_at: None,
            last_error: None,
            expires_at: at(2),
            status: OutboxStatus::Pending,
        };
        assert_eq!(
            serde_json::to_value(&item).unwrap(),
            json!({
                "id": "o", "kind": "k", "target": key(), "payloadRef": "p", "firstSentAt": 1,
                "attempts": 0, "maxAttempts": 3, "nextAttemptAt": null, "expiresAt": 2, "status": "pending"
            })
        );
        let item = OutboxItem {
            last_error: Some("e".into()),
            ..item
        };
        assert_eq!(serde_json::to_value(&item).unwrap()["lastError"], "e");

        let thread = SealedThread {
            peer: key(),
            state: SealedState::Ready,
            devices: vec![],
            suite: "s".into(),
            classical_only: true,
        };
        assert_eq!(
            serde_json::to_value(thread).unwrap(),
            json!({ "peer": key(), "state": "ready", "devices": [], "suite": "s", "classicalOnly": true })
        );

        assert_eq!(
            serde_json::to_value(RelayPolicy::default()).unwrap(),
            json!({
                "holdFor": "friends", "maxItems": 1000, "maxPerPeer": 50, "maxPerTarget": 20,
                "maxPayloadBytes": 16384, "maxTtlMs": 5_184_000_000_u64
            })
        );
        let policy: RelayPolicy =
            serde_json::from_value(json!({ "maxBytes": 7, "slotFloorMs": 9 })).unwrap();
        assert_eq!(
            (policy.max_bytes, policy.slot_floor_ms, policy.max_items),
            (Some(7), Some(9), 1000)
        );

        let locks = SettingLocks {
            requests: Some(SettingLock {
                value: RequestsAnswer::NotAllowed,
                reason: "r".into(),
            }),
            ..SettingLocks::default()
        };
        assert_eq!(
            serde_json::to_value(&locks).unwrap(),
            json!({ "requests": { "value": "not_allowed", "reason": "r" } })
        );
        assert!(serde_json::from_value::<SettingLocks>(json!({ "future": 1 })).is_err());

        let entry: DeviceEntry = serde_json::from_value(json!({
            "key": key(), "status": "suspended", "addedBy": null, "addedAt": 1,
            "removedBy": null, "removedAt": null, "reason": "dispute"
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(entry).unwrap(),
            json!({
                "key": key(), "status": "suspended", "addedBy": null, "addedAt": 1,
                "removedBy": null, "removedAt": null, "conflict": false, "reason": "dispute"
            })
        );
    }

    #[test]
    fn bridge_replies_keep_their_shapes() {
        assert_eq!(
            serde_json::to_value(BridgeQueuedInvite::new("i".into())).unwrap(),
            json!({ "value": "i", "queued": true })
        );
        let offer = LinkOffer {
            v: 1,
            key: key(),
            nonce: "n".repeat(22),
            expires_at: at(5),
            dial: vec![],
        };
        let state = existing_device_state(offer, key(), key());
        let link = BridgeDeviceLink::new("l", state.clone(), None);
        assert_eq!(
            serde_json::to_value(link).unwrap(),
            json!({ "id": "l", "state": state, "words": null })
        );
        let link = BridgeDeviceLink::new("l", state, Some(["a", "b", "c", "d"]));
        assert_eq!(
            serde_json::to_value(link).unwrap()["words"],
            json!(["a", "b", "c", "d"])
        );
    }
}
