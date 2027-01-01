use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;

#[cfg(feature = "world")]
use crate::social::SocialStore;
use crate::{
    identity::PeerKey,
    protocol::GroupCard,
    record::RecordLimits,
    social::{
        OpaqueSocialRecord, RecordId, SocialStoreError, SocialTransaction, UnixMillis,
        MAX_GROUP_MEMBERS, MAX_PENDING_INVITES,
    },
};

use super::{GroupError, PeerError};

pub(super) const OWNED_KIND: &str = crate::sync::messages::GROUP_KIND;
pub(super) const MEMBERSHIP_KIND: &str = crate::sync::messages::MEMBERSHIP_KIND;

/// whether a group row from a sibling is a sound record for its kind and key; a decline, leave
/// or deletion keeps its last body, so tombstones are checked the same way.
pub(in crate::peer::core) fn synced_value(kind: &str, id: &str, value: &Value) -> bool {
    match kind {
        OWNED_KIND => serde_json::from_value::<OwnedGroup>(value.clone())
            .is_ok_and(|body| body.group_id == id && validate_owned(&body).is_ok()),
        MEMBERSHIP_KIND => serde_json::from_value::<Membership>(value.clone()).is_ok_and(|body| {
            body.owner.canonical_text().is_ok()
                && membership_id(&body.owner, &body.invite_id) == id
                && validate_membership(&body).is_ok()
        }),
        _ => false,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, zod_gen_derive::ZodSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct OwnedGroup {
    #[serde(rename = "groupId")]
    pub group_id: String,
    pub card: GroupCard,
    pub members: Vec<PeerKey>,
    pub pending: Vec<PendingInvite>,
}

#[derive(Debug, Clone, Serialize, Deserialize, zod_gen_derive::ZodSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct PendingInvite {
    pub id: String,
    pub peer: PeerKey,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, zod_gen_derive::ZodSchema)]
pub(crate) enum MembershipStatus {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "member")]
    Member,
}

#[derive(Debug, Clone, Serialize, Deserialize, zod_gen_derive::ZodSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct Membership {
    #[serde(rename = "groupId")]
    pub group_id: String,
    #[serde(rename = "inviteId")]
    pub invite_id: String,
    pub owner: PeerKey,
    pub card: GroupCard,
    pub status: MembershipStatus,
    #[serde(rename = "expiresAt", default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<UnixMillis>,
    /// the owner device that signed the invite; replies go to it, since group records live on
    /// that device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<PeerKey>,
}

#[derive(Debug, Clone)]
pub(super) struct Entry<T> {
    pub row: OpaqueSocialRecord,
    pub body: T,
}

#[derive(Debug, Default)]
pub(super) struct GroupRecords {
    pub owned: Vec<Entry<OwnedGroup>>,
    pub member_of: Vec<Entry<Membership>>,
    pub invites: Vec<Entry<Membership>>,
    pub all_memberships: Vec<Entry<Membership>>,
}

#[derive(Debug, Clone, Serialize, zod_gen_derive::ZodSchema)]
pub struct PeerGroupsSnapshot {
    pub owned: Vec<GroupSnapshotEntry>,
    #[serde(rename = "memberOf")]
    pub member_of: Vec<GroupSnapshotEntry>,
    pub invites: Vec<GroupSnapshotEntry>,
}

#[derive(Debug, Clone, Serialize, zod_gen_derive::ZodSchema)]
pub struct GroupSnapshotEntry {
    pub row: GroupSnapshotRow,
    pub body: Value,
}

#[derive(Debug, Clone, Serialize, zod_gen_derive::ZodSchema)]
pub struct GroupSnapshotRow {
    #[serde(rename = "recordKind")]
    pub record_kind: String,
    pub id: String,
    pub revision: u64,
    #[serde(rename = "updatedAt")]
    pub updated_at: i64,
    #[serde(rename = "deletedAt")]
    pub deleted_at: Option<i64>,
    pub version: u32,
    pub value: Value,
}

#[cfg(feature = "world")]
pub(crate) struct SeedGroupRecord {
    pub group_id: String,
    pub card: GroupCard,
    pub owner: PeerKey,
    pub members: Vec<PeerKey>,
    pub pending: Vec<(String, PeerKey)>,
    pub membership: Option<SeedGroupMembership>,
    pub updated_at: UnixMillis,
}

#[cfg(feature = "world")]
pub(crate) struct SeedGroupMembership {
    pub invite_id: String,
    pub status: SeedGroupMembershipStatus,
}

#[cfg(feature = "world")]
pub(crate) enum SeedGroupMembershipStatus {
    Pending,
    Member,
}

impl From<OpaqueSocialRecord> for GroupSnapshotRow {
    fn from(row: OpaqueSocialRecord) -> Self {
        Self {
            record_kind: row.record_kind,
            id: row.id.into_string(),
            revision: row.revision,
            updated_at: row.updated_at,
            deleted_at: row.deleted_at,
            version: row.v,
            value: row.value,
        }
    }
}

#[cfg(feature = "world")]
pub(crate) async fn seed_groups(
    store: &dyn SocialStore,
    local_peer: &PeerKey,
    groups: &[SeedGroupRecord],
) -> Result<(), GroupError> {
    let mut tx = store
        .begin()
        .await
        .map_err(|error| GroupError::failed(error.to_string()))?;
    for group in groups {
        if group.owner == *local_peer {
            let body = OwnedGroup {
                group_id: group.group_id.clone(),
                card: group.card.clone(),
                members: group.members.clone(),
                pending: group
                    .pending
                    .iter()
                    .map(|(id, peer)| PendingInvite {
                        id: id.clone(),
                        peer: peer.clone(),
                    })
                    .collect(),
            };
            validate_owned(&body)?;
            put(
                tx.as_mut(),
                OWNED_KIND,
                &body.group_id,
                &body,
                None,
                group.updated_at,
                false,
            )
            .await
            .map_err(|error| GroupError::failed(error.to_string()))?;
        }
        if let Some(seed) = &group.membership {
            let body = Membership {
                group_id: group.group_id.clone(),
                invite_id: seed.invite_id.clone(),
                owner: group.owner.clone(),
                card: group.card.clone(),
                status: match seed.status {
                    SeedGroupMembershipStatus::Pending => MembershipStatus::Pending,
                    SeedGroupMembershipStatus::Member => MembershipStatus::Member,
                },
                expires_at: None,
                device: None,
            };
            validate_membership(&body)?;
            let id = membership_id(&body.owner, &body.invite_id);
            put(
                tx.as_mut(),
                MEMBERSHIP_KIND,
                &id,
                &body,
                None,
                group.updated_at,
                false,
            )
            .await
            .map_err(|error| GroupError::failed(error.to_string()))?;
        }
    }
    tx.commit()
        .await
        .map_err(|error| GroupError::failed(error.to_string()))?;
    Ok(())
}

impl GroupRecords {
    pub fn snapshot(self) -> PeerGroupsSnapshot {
        fn entries<T: Serialize>(values: Vec<Entry<T>>) -> Vec<GroupSnapshotEntry> {
            values
                .into_iter()
                .map(|Entry { row, body }| GroupSnapshotEntry {
                    row: row.into(),
                    body: serde_json::to_value(body).expect("validated group record serializes"),
                })
                .collect()
        }
        PeerGroupsSnapshot {
            owned: entries(self.owned),
            member_of: entries(self.member_of),
            invites: entries(self.invites),
        }
    }
}

/// one owned group, a tombstone included, so a queued notice can tell a deleted group apart.
pub(super) async fn owned_any(
    tx: &mut dyn SocialTransaction,
    group_id: &str,
) -> Result<Option<Entry<OwnedGroup>>, PeerError> {
    let rows = tx.list_opaque(OWNED_KIND, RecordLimits::DEFAULT).await?;
    Ok(
        parse_rows::<OwnedGroup>(rows, |body| body.group_id.clone())?
            .into_iter()
            .find(|entry| entry.body.group_id == group_id),
    )
}

pub(super) async fn read(
    tx: &mut dyn SocialTransaction,
    now: UnixMillis,
) -> Result<GroupRecords, PeerError> {
    let limits = RecordLimits::DEFAULT;
    let mut owned = parse_rows::<OwnedGroup>(tx.list_opaque(OWNED_KIND, limits).await?, |body| {
        body.group_id.clone()
    })?;
    for entry in &owned {
        validate_owned(&entry.body).map_err(|error| corrupt(&entry.row, error.detail))?;
    }
    owned.retain(|entry| entry.row.deleted_at.is_none());
    owned.sort_by(|left, right| newest(&left.row, &right.row));

    let all_memberships =
        parse_rows::<Membership>(tx.list_opaque(MEMBERSHIP_KIND, limits).await?, |body| {
            membership_id(&body.owner, &body.invite_id)
        })?;
    for entry in &all_memberships {
        validate_membership(&entry.body).map_err(|error| corrupt(&entry.row, error.detail))?;
    }
    let active: Vec<_> = all_memberships
        .iter()
        .filter(|entry| entry.row.deleted_at.is_none())
        .cloned()
        .collect();
    let mut member_of: Vec<_> = active
        .iter()
        .filter(|entry| entry.body.status == MembershipStatus::Member)
        .cloned()
        .collect();
    let mut invites: Vec<_> = active
        .into_iter()
        .filter(|entry| {
            entry.body.status == MembershipStatus::Pending
                && entry.body.expires_at.is_none_or(|expires| expires > now)
        })
        .collect();
    member_of.sort_by(|left, right| newest(&left.row, &right.row));
    invites.sort_by(|left, right| newest(&left.row, &right.row));
    Ok(GroupRecords {
        owned,
        member_of,
        invites,
        all_memberships,
    })
}

fn parse_rows<T: DeserializeOwned>(
    rows: Vec<OpaqueSocialRecord>,
    key_of: impl Fn(&T) -> String,
) -> Result<Vec<Entry<T>>, PeerError> {
    rows.into_iter()
        .map(|row| {
            let body: T = serde_json::from_value(row.value.clone())
                .map_err(|error| corrupt(&row, format!("invalid group record body: {error}")))?;
            if row.v != 1 || row.id.as_str() != key_of(&body) {
                return Err(corrupt(
                    &row,
                    "group record key or version does not match".to_owned(),
                ));
            }
            Ok(Entry { row, body })
        })
        .collect()
}

pub(super) fn validate_owned(body: &OwnedGroup) -> Result<(), GroupError> {
    if body.group_id.is_empty()
        || body.group_id.chars().count() > 128
        || !body.card.within_bounds()
        || body.members.len() > MAX_GROUP_MEMBERS
        || body.pending.len() > MAX_PENDING_INVITES
        || body.members.len() + body.pending.len() > MAX_GROUP_MEMBERS
    {
        return Err(GroupError::failed(
            "stored group record is outside its bounds",
        ));
    }
    let mut peers = std::collections::HashSet::new();
    if body
        .members
        .iter()
        .chain(body.pending.iter().map(|invite| &invite.peer))
        .any(|peer| !peers.insert(peer))
    {
        return Err(GroupError::failed(
            "stored group record has duplicate members",
        ));
    }
    let mut ids = std::collections::HashSet::new();
    if body.pending.iter().any(|invite| {
        invite.id.is_empty() || invite.id.chars().count() > 128 || !ids.insert(&invite.id)
    }) {
        return Err(GroupError::failed(
            "stored group record has invalid invitations",
        ));
    }
    Ok(())
}

pub(super) fn validate_membership(body: &Membership) -> Result<(), GroupError> {
    if body.group_id.is_empty()
        || body.group_id.chars().count() > 128
        || body.invite_id.is_empty()
        || body.invite_id.chars().count() > 128
        || !body.card.within_bounds()
    {
        return Err(GroupError::failed(
            "stored group membership is outside its bounds",
        ));
    }
    Ok(())
}

pub(in crate::peer::core) async fn put<T: Serialize>(
    tx: &mut dyn SocialTransaction,
    kind: &str,
    id: &str,
    body: &T,
    previous: Option<&OpaqueSocialRecord>,
    at: UnixMillis,
    deleted: bool,
) -> Result<(), PeerError> {
    let record_id = RecordId::new(id.to_owned()).map_err(PeerError::Invalid)?;
    let value = serde_json::to_value(body)?;
    let revision = previous.map_or(0, |row| row.revision + 1);
    let record = OpaqueSocialRecord::new(
        kind.to_owned(),
        record_id.clone(),
        revision,
        at.get(),
        deleted.then_some(at.get()),
        1,
        value,
    )
    .map_err(PeerError::Invalid)?;
    tx.compare_exchange_opaque(
        kind,
        &record_id,
        previous.map(|row| row.revision),
        record,
        RecordLimits::DEFAULT,
    )
    .await?;
    Ok(())
}

pub(super) fn membership_id(owner: &PeerKey, invite_id: &str) -> String {
    let owner = owner.canonical_text().expect("validated peer key");
    serde_json::to_string(&[owner, invite_id.to_owned()]).expect("string pair serializes")
}

fn newest(left: &OpaqueSocialRecord, right: &OpaqueSocialRecord) -> std::cmp::Ordering {
    right
        .updated_at
        .cmp(&left.updated_at)
        .then_with(|| left.id.as_str().cmp(right.id.as_str()))
}

fn corrupt(row: &OpaqueSocialRecord, reason: String) -> PeerError {
    SocialStoreError::CorruptRecord {
        record_id: row.id.as_str().to_owned(),
        reason,
    }
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{identity::Ed25519Signer, protocol::GroupCard};

    #[test]
    fn owned_group_member_bound_accepts_256_and_rejects_257() {
        let members: Vec<_> = (0..=MAX_GROUP_MEMBERS)
            .map(|index| {
                let mut seed = [0; 32];
                seed[..8].copy_from_slice(&(index as u64).to_le_bytes());
                Ed25519Signer::from_seed(&seed).key().clone()
            })
            .collect();
        let body = |members| OwnedGroup {
            group_id: "group-1".to_owned(),
            card: GroupCard::new("garden".to_owned(), None, None),
            members,
            pending: Vec::new(),
        };

        assert!(validate_owned(&body(members[..MAX_GROUP_MEMBERS].to_vec())).is_ok());
        assert!(validate_owned(&body(members)).is_err());
    }
}
