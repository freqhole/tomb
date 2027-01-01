//! the shared block-management fixture: block and unblock decisions (with the requests a block
//! settles) and the blocked list. the ts engine reads the same file.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::friend::{FriendDirection, FriendEdge, FriendStatus};
use crate::identity::PeerKey;
use crate::record::{Envelope, Enveloped};
use crate::social::{
    list_blocked, record_id_lookup_key, BlockedCursor, BlockedQuery, DecisionIds, DeltaOperation,
    FriendRequestStatus, OutboundRequestBody, PartyRef, PendingRequest, SocialRecord,
    SocialService, SocialSnapshot, UnixMillis, DEFAULT_BLOCKED_LIMIT, MAX_BLOCKED_LIMIT,
};

use super::super::super::request::tests::{caller, edge_operation, key, policy, service, snapshot};

#[derive(Deserialize)]
struct Fixture {
    local_peer: String,
    remote_peer: String,
    other_peer: String,
    named_peers: BTreeMap<String, String>,
    block_cases: Vec<BlockCase>,
    blocked_list_cases: Vec<ListCase>,
}

#[derive(Deserialize)]
struct RequestInput {
    id: String,
    from: Option<String>,
    to: Option<String>,
    status: String,
    #[serde(default)]
    deleted: bool,
}

#[derive(Deserialize)]
struct ExistingEdge {
    status: String,
    deleted: bool,
}

#[derive(Deserialize)]
struct BlockCase {
    name: String,
    command: String,
    existing_edge: Option<ExistingEdge>,
    #[serde(default)]
    pending: Vec<RequestInput>,
    #[serde(default)]
    outbound: Vec<RequestInput>,
    now: i64,
    expected_edge: Value,
    expected_requests: Vec<Value>,
}

#[derive(Deserialize)]
struct ListEdge {
    peer: String,
    status: String,
    deleted: bool,
    updated_at: i64,
}

#[derive(Deserialize)]
struct ListCursor {
    blocked_at: i64,
    peer: String,
}

#[derive(Deserialize)]
struct ListItem {
    peer: String,
    blocked_at: i64,
}

#[derive(Deserialize)]
struct ListCase {
    name: String,
    edges: Vec<ListEdge>,
    limit: Option<usize>,
    after: Option<ListCursor>,
    expected: Vec<ListItem>,
    expected_next: Option<ListCursor>,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!(
        "../../../../fixtures/social/block-management.json"
    ))
    .unwrap()
}

impl Fixture {
    fn peer(&self, name: &str) -> PeerKey {
        key(match name {
            "remote" => &self.remote_peer,
            "other" => &self.other_peer,
            named => &self.named_peers[named],
        })
    }
}

fn existing_edge(peer: &PeerKey, status: &str, deleted: bool) -> FriendEdge {
    let mut edge = FriendEdge::new(
        "existing-edge",
        Some(peer.clone()),
        None,
        FriendStatus::parse(status).unwrap(),
        FriendDirection::Inbound,
        1,
    );
    if deleted {
        edge.deleted_at = Some(1);
    }
    edge
}

fn pending(fixture: &Fixture, input: &RequestInput) -> PendingRequest {
    let from = fixture.peer(input.from.as_deref().unwrap_or("remote"));
    let mut record: PendingRequest = serde_json::from_value(json!({
        "id": input.id, "rev": 0, "updated_at": 1, "deleted_at": null, "v": 1,
        "request_id": input.id,
        "from": { "key": from.canonical_text().unwrap(), "card": null },
        "received_at": 1,
        "status": input.status,
    }))
    .unwrap();
    if input.deleted {
        record.envelope.deleted_at = Some(1);
    }
    record
}

fn outbound(fixture: &Fixture, input: &RequestInput) -> Enveloped<OutboundRequestBody> {
    let mut record = Enveloped::new(
        Envelope::new(input.id.as_str(), 1).unwrap(),
        OutboundRequestBody::new(
            PartyRef::new(fixture.peer(input.to.as_deref().unwrap_or("remote")), None),
            UnixMillis::new(1).unwrap(),
            None,
            FriendRequestStatus::parse(&input.status),
        ),
    )
    .unwrap();
    if input.deleted {
        record.envelope.deleted_at = Some(1);
    }
    record
}

/// the request operations of a delta in the shape the shared fixture uses.
fn request_operations(operations: &[DeltaOperation]) -> Vec<Value> {
    operations
        .iter()
        .filter_map(|operation| match operation {
            DeltaOperation::Tombstone {
                record_kind,
                id,
                expected_rev,
                ..
            } => Some(json!({
                "kind": record_kind.as_str(), "op": "tombstone",
                "id": id.as_str(), "expected_rev": expected_rev,
            })),
            DeltaOperation::Upsert {
                record: SocialRecord::PendingRequest(record),
            } => Some(json!({
                "kind": "pending_request", "op": "upsert", "id": record.envelope.id,
                "status": record.body.status.as_str(), "rev": record.envelope.rev,
            })),
            _ => None,
        })
        .collect()
}

/// applies a delta the way a store would, for the replay check.
pub(super) fn apply(stored: &mut SocialSnapshot, operations: &[DeltaOperation]) {
    for operation in operations {
        match operation {
            DeltaOperation::Tombstone { id, deleted_at, .. } => {
                for request in &mut stored.outbound_requests {
                    if request.envelope.id == id.as_str() {
                        request.envelope.rev += 1;
                        request.envelope.updated_at = deleted_at.get();
                        request.envelope.deleted_at = Some(deleted_at.get());
                    }
                }
            }
            DeltaOperation::Upsert {
                record: SocialRecord::FriendEdge(edge),
            } => match stored
                .edges
                .iter_mut()
                .find(|row| row.record_id == edge.record_id)
            {
                Some(row) => *row = edge.clone(),
                None => stored.edges.push(edge.clone()),
            },
            DeltaOperation::Upsert {
                record: SocialRecord::PendingRequest(request),
            } => {
                for row in &mut stored.pending_requests {
                    if row.envelope.id == request.envelope.id {
                        *row = request.clone();
                    }
                }
            }
            _ => {}
        }
    }
}

pub(super) fn decide(
    command: &str,
    stored: &SocialSnapshot,
    remote: &PeerKey,
    now: i64,
) -> crate::social::Decision {
    let now = UnixMillis::new(now).unwrap();
    let mut values = BTreeMap::new();
    values.insert(
        record_id_lookup_key(
            "block-event",
            "friend_edge",
            &remote.canonical_text().unwrap(),
        ),
        "new-edge".to_owned(),
    );
    let ids = DecisionIds {
        event_key: "block-event".to_owned(),
        values,
    };
    let policy = policy(1, None);
    match command {
        "block" => service().block_peer(&caller(), stored, remote, &policy, now, &ids),
        _ => service().unblock_peer(&caller(), stored, remote, &policy, now),
    }
    .unwrap()
}

#[test]
fn block_cases_match_shared_fixture() {
    let fixture = fixture();
    let remote = key(&fixture.remote_peer);
    for case in &fixture.block_cases {
        let mut stored = snapshot(&fixture.local_peer);
        if let Some(existing) = &case.existing_edge {
            stored
                .edges
                .push(existing_edge(&remote, &existing.status, existing.deleted));
        }
        stored.pending_requests = case
            .pending
            .iter()
            .map(|input| pending(&fixture, input))
            .collect();
        stored.outbound_requests = case
            .outbound
            .iter()
            .map(|input| outbound(&fixture, input))
            .collect();

        let decision = decide(&case.command, &stored, &remote, case.now);
        assert!(decision.delta.claim.is_none(), "{}", case.name);
        assert!(decision.effects.is_empty(), "{}", case.name);
        assert_eq!(
            edge_operation(&decision.delta.operations),
            case.expected_edge,
            "{}",
            case.name
        );
        assert_eq!(
            request_operations(&decision.delta.operations),
            case.expected_requests,
            "{}",
            case.name
        );

        // replaying the command on the resulting state changes nothing.
        apply(&mut stored, &decision.delta.operations);
        let replay = decide(&case.command, &stored, &remote, case.now + 1);
        assert!(replay.delta.operations.is_empty(), "{}", case.name);
    }
}

#[test]
fn blocking_yourself_is_refused() {
    let fixture = fixture();
    let local = key(&fixture.local_peer);
    assert!(service()
        .block_peer(
            &caller(),
            &snapshot(&fixture.local_peer),
            &local,
            &policy(1, None),
            UnixMillis::new(1).unwrap(),
            &DecisionIds {
                event_key: "e".to_owned(),
                values: BTreeMap::new(),
            },
        )
        .is_err());
}

fn listed(fixture: &Fixture, case: &ListCase) -> SocialSnapshot {
    let mut stored = snapshot(&fixture.local_peer);
    for row in &case.edges {
        let mut edge = FriendEdge::new(
            format!("edge-{}", row.peer),
            Some(fixture.peer(&row.peer)),
            None,
            FriendStatus::parse(&row.status).unwrap(),
            FriendDirection::Inbound,
            1,
        );
        edge.updated_at = row.updated_at;
        edge.deleted_at = row.deleted.then_some(row.updated_at);
        stored.edges.push(edge);
    }
    stored
}

#[test]
fn blocked_list_cases_match_shared_fixture() {
    let fixture = fixture();
    for case in &fixture.blocked_list_cases {
        let page = list_blocked(
            &listed(&fixture, case),
            &BlockedQuery {
                limit: case.limit,
                after: case.after.as_ref().map(|cursor| BlockedCursor {
                    blocked_at: cursor.blocked_at,
                    peer: fixture.peer(&cursor.peer),
                }),
            },
        );
        let items: Vec<(PeerKey, i64)> = page
            .items
            .iter()
            .map(|item| (item.peer.clone(), item.blocked_at))
            .collect();
        let expected: Vec<(PeerKey, i64)> = case
            .expected
            .iter()
            .map(|item| (fixture.peer(&item.peer), item.blocked_at))
            .collect();
        assert_eq!(items, expected, "{}", case.name);
        assert_eq!(
            page.next.map(|cursor| (cursor.blocked_at, cursor.peer)),
            case.expected_next
                .as_ref()
                .map(|cursor| (cursor.blocked_at, fixture.peer(&cursor.peer))),
            "{}",
            case.name
        );
    }
}

#[test]
fn blocked_list_page_size_is_bounded() {
    let mut stored = snapshot(&fixture().local_peer);
    for index in 0..MAX_BLOCKED_LIMIT + 5 {
        let mut edge = FriendEdge::new(
            format!("edge-{index}"),
            Some(key(&format!("ed25519-v1:{index:064x}"))),
            None,
            FriendStatus::Blocked,
            FriendDirection::Inbound,
            1,
        );
        edge.updated_at = index as i64 + 1;
        stored.edges.push(edge);
    }
    let default = list_blocked(&stored, &BlockedQuery::default());
    assert_eq!(default.items.len(), DEFAULT_BLOCKED_LIMIT);
    let capped = list_blocked(
        &stored,
        &BlockedQuery {
            limit: Some(10_000),
            after: None,
        },
    );
    assert_eq!(capped.items.len(), MAX_BLOCKED_LIMIT);
}
