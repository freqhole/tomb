//! the social part of the `snapshot` reply and the profile reads: the connection, the own
//! profile (`profileGet` answers the same `PeerProfile`), avatars, friend statuses, version
//! notices and groups, plus the group failure codes. the snapshot maps keyed by peer key are
//! records of these value types.

use zod_gen::ZodGenerator;

use crate::{
    peer::{
        core::groups::{
            GroupSnapshotEntry, GroupSnapshotRow, Membership, MembershipStatus, OwnedGroup,
            PendingInvite,
        },
        AvatarView, GroupErrorCode, PeerGroupsSnapshot, PeerProfile, TransportStatus,
        VersionNotice,
    },
    social::{ContactProfile, ProfileStatus},
};

pub(crate) fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<TransportStatus>("TransportStatus");
    generator.add_schema::<ContactProfile>("ContactProfile");
    generator.add_schema::<ProfileStatus>("ProfileStatus");
    generator.add_schema::<PeerProfile>("PeerProfile");
    generator.add_schema::<AvatarView>("AvatarView");
    generator.add_schema::<VersionNotice>("VersionNotice");
    generator.add_schema::<PendingInvite>("GroupPendingInvite");
    generator.add_schema::<OwnedGroup>("OwnedGroup");
    generator.add_schema::<MembershipStatus>("GroupMembershipStatus");
    generator.add_schema::<Membership>("GroupMembership");
    generator.add_schema::<GroupSnapshotRow>("GroupSnapshotRow");
    generator.add_schema::<GroupSnapshotEntry>("GroupSnapshotEntry");
    generator.add_schema::<PeerGroupsSnapshot>("PeerGroupsSnapshot");
    generator.add_schema::<GroupErrorCode>("GroupErrorCode");
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde_json::{json, Value};

    use super::*;
    use crate::version::Semver;

    fn round_trip<T: serde::de::DeserializeOwned + serde::Serialize>(value: Value) {
        let parsed: T = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), value);
    }

    #[test]
    fn snapshot_social_values_keep_their_json() {
        let statuses = [
            TransportStatus::Online,
            TransportStatus::Connecting,
            TransportStatus::Offline,
        ];
        assert_eq!(json!(statuses), json!(["online", "connecting", "offline"]));

        let avatar = |avatar: Option<&str>, avatar_pending| AvatarView {
            avatar: avatar.map(Into::into),
            avatar_pending,
        };
        assert_eq!(
            json!(avatar(Some("data:x"), false)),
            json!({ "avatar": "data:x" })
        );
        assert_eq!(json!(avatar(None, true)), json!({ "avatarPending": true }));
        assert_eq!(json!(avatar(None, false)), json!({}));

        let notices = [
            VersionNotice::Deprecated,
            VersionNotice::UpdateRequired {
                min: Semver::parse("1.2.3").unwrap(),
            },
        ];
        assert_eq!(
            json!(notices),
            json!([{ "kind": "deprecated" }, { "kind": "update-required", "min": "1.2.3" }])
        );

        round_trip::<ProfileStatus>(
            json!({ "text": "out", "emoji": "x", "clearAt": 5, "via": "app" }),
        );
        round_trip::<ProfileStatus>(json!({ "text": "out" }));
        assert!(
            serde_json::from_value::<ProfileStatus>(json!({ "text": "out", "clear_at": 5 }))
                .is_err()
        );

        let profile = PeerProfile {
            card: ContactProfile {
                name: "ada".into(),
                bio: None,
                avatar: Some("blake3:x".into()),
                accent: Some(3),
            },
            ext: BTreeMap::from([("app".into(), json!({ "v": 1 }))]),
            status: None,
        };
        assert_eq!(
            json!(profile),
            json!({
                "name": "ada", "bio": null, "avatar": "blake3:x", "accent": 3,
                "ext": { "app": { "v": 1 } }, "status": null,
            })
        );

        let codes = [
            GroupErrorCode::AlreadyInvited,
            GroupErrorCode::AlreadyMember,
            GroupErrorCode::Failed,
            GroupErrorCode::InvalidAnswer,
            GroupErrorCode::InvalidCard,
            GroupErrorCode::LimitReached,
            GroupErrorCode::NotAFriend,
            GroupErrorCode::NotActive,
            GroupErrorCode::NotFound,
            GroupErrorCode::Unreachable,
            GroupErrorCode::Unsupported,
        ];
        for code in codes {
            assert_eq!(json!(code), json!(code.as_str()));
        }
    }

    #[test]
    fn group_snapshot_keeps_its_json() {
        let peer = format!("ed25519-v1:{}", "a".repeat(64));
        let owned = json!({
            "groupId": "g", "card": { "name": "g" }, "members": [peer],
            "pending": [{ "id": "i", "peer": peer }],
        });
        round_trip::<OwnedGroup>(owned.clone());
        let membership = json!({
            "groupId": "g", "inviteId": "i", "owner": peer, "card": { "name": "g" },
            "status": "member", "expiresAt": 7,
        });
        round_trip::<Membership>(membership.clone());
        round_trip::<Membership>(json!({
            "groupId": "g", "inviteId": "i", "owner": peer, "card": { "name": "g" },
            "status": "pending",
        }));
        assert!(serde_json::from_value::<OwnedGroup>(json!({
            "group_id": "g", "card": { "name": "g" }, "members": [], "pending": [],
        }))
        .is_err());
        assert_eq!(json!(MembershipStatus::Pending), json!("pending"));

        let row = GroupSnapshotRow {
            record_kind: "peer_group".into(),
            id: "r".into(),
            revision: 2,
            updated_at: 3,
            deleted_at: None,
            version: 1,
            value: json!({}),
        };
        let snapshot = PeerGroupsSnapshot {
            owned: vec![GroupSnapshotEntry {
                row,
                body: owned.clone(),
            }],
            member_of: vec![],
            invites: vec![],
        };
        assert_eq!(
            json!(snapshot),
            json!({
                "owned": [{
                    "row": {
                        "recordKind": "peer_group", "id": "r", "revision": 2, "updatedAt": 3,
                        "deletedAt": null, "version": 1, "value": {},
                    },
                    "body": owned,
                }],
                "memberOf": [],
                "invites": [],
            })
        );
    }
}
