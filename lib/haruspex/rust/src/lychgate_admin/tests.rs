use super::*;
use crate::acl::sqlite::SqliteGrantStore;
use crate::acl::{AccessChangeSubject, Role};
use crate::friend::sqlite::SqliteFriendStore;
use crate::friend::{FriendDirection, FriendEdge};
use crate::group::sqlite::SqliteGroupStore;
use crate::identity::foundation::IrohTransport;
use crate::identity::sqlite::SqliteIdentityStore;
use crate::identity::{DeviceNode, Identity, IrohNodeId, PeerKey};
use crate::profile::sqlite::SqlitePeerDirectory;
use crate::profile::PeerProfile;
use crate::sqlite::test_pool;
use sqlx::SqlitePool;
use std::sync::Arc;
use uuid::Uuid;

#[test]
fn profile_accents_keep_the_legacy_serialized_string_shape() {
    for (color, expected) in [
        (Some(0x12abef), Some("#12abef")),
        (Some(0), Some("#000000")),
        (Some(0x1234567), Some("#1234567")),
        (Some(-1), Some("#-000001")),
        (None, None),
    ] {
        let request = LychgateAdminRequest::SetProfile {
            display_name: None,
            bio: None,
            accent_color: color,
        };
        let response = LychgateAdminResponse::Profile {
            display_name: None,
            bio: None,
            accent_color: color,
        };
        let request_json = serde_json::to_value(&request).unwrap();
        let response_json = serde_json::to_value(&response).unwrap();
        assert_eq!(
            request_json["SetProfile"]["accent_color"],
            serde_json::json!(expected)
        );
        assert_eq!(
            response_json["Profile"]["accent_color"],
            serde_json::json!(expected)
        );
        assert_eq!(
            serde_json::from_value::<LychgateAdminRequest>(request_json).unwrap(),
            request
        );
        assert_eq!(
            serde_json::from_value::<LychgateAdminResponse>(response_json).unwrap(),
            response
        );
    }
}

#[test]
fn profile_accents_accept_legacy_strings_and_reject_malformed_values() {
    for (hex, expected) in [
        ("#abc", Some(0xabc)),
        ("###1234567", Some(0x1234567)),
        ("#-000001", Some(-1)),
    ] {
        let request: LychgateAdminRequest = serde_json::from_value(serde_json::json!({
            "SetProfile": { "accent_color": hex }
        }))
        .unwrap();
        let response: LychgateAdminResponse = serde_json::from_value(serde_json::json!({
            "Profile": { "accent_color": hex }
        }))
        .unwrap();
        assert!(
            matches!(request, LychgateAdminRequest::SetProfile { accent_color, .. } if accent_color == expected)
        );
        assert!(
            matches!(response, LychgateAdminResponse::Profile { accent_color, .. } if accent_color == expected)
        );
    }

    for value in [serde_json::json!("#xyz"), serde_json::json!(123)] {
        let request = serde_json::json!({ "SetProfile": { "accent_color": value } });
        let response = serde_json::json!({ "Profile": { "accent_color": value } });
        assert!(serde_json::from_value::<LychgateAdminRequest>(request).is_err());
        assert!(serde_json::from_value::<LychgateAdminResponse>(response).is_err());
    }

    assert!(
        serde_json::from_value::<LychgateAdminRequest>(serde_json::json!({
            "SetProfile": {}
        }))
        .is_ok()
    );
    assert!(
        serde_json::from_value::<LychgateAdminResponse>(serde_json::json!({
            "Profile": {}
        }))
        .is_ok()
    );
}

struct Harness {
    identities: SqliteIdentityStore,
    friends: SqliteFriendStore,
    peers: SqlitePeerDirectory,
    grants: SqliteGrantStore,
    evaluator: AclEvaluator,
    access_changed: AccessChangeBus,
}

async fn harness() -> Harness {
    let pool: SqlitePool = test_pool().await;
    let grants: Arc<dyn GrantStore> = Arc::new(SqliteGrantStore::new(pool.clone()));
    let groups = Arc::new(SqliteGroupStore::new(pool.clone()));
    Harness {
        identities: SqliteIdentityStore::new(pool.clone()),
        friends: SqliteFriendStore::new(pool.clone()),
        peers: SqlitePeerDirectory::new(pool.clone()),
        grants: SqliteGrantStore::new(pool.clone()),
        evaluator: AclEvaluator::new(grants, groups),
        access_changed: AccessChangeBus::new(),
    }
}

fn admin<'a>(h: &'a Harness) -> LychgateAdmin<'a> {
    LychgateAdmin {
        local_node_id: "hub-node".to_string(),
        identities: &h.identities,
        friends: &h.friends,
        peers: &h.peers,
        grants: &h.grants,
        evaluator: &h.evaluator,
        access_changed: Some(&h.access_changed),
    }
}

fn admin_caller() -> Caller {
    Caller::new("admin-node", Role::Admin)
}

fn viewer_caller() -> Caller {
    Caller::new("viewer-node", Role::Viewer)
}

#[tokio::test]
async fn non_admin_caller_gets_not_admin_for_every_request() {
    let h = harness().await;
    let handler = admin(&h);
    let response = handler
        .handle(&viewer_caller(), LychgateAdminRequest::FriendList, 100)
        .await;
    assert_eq!(response, LychgateAdminResponse::NotAdmin);
}

fn peer_a() -> String {
    "ab".repeat(32)
}

#[tokio::test]
async fn friend_allow_creates_an_allowed_edge() {
    let h = harness().await;
    let handler = admin(&h);
    let response = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::FriendAllow { node_id: peer_a() },
            100,
        )
        .await;
    assert_eq!(
        response,
        LychgateAdminResponse::FriendAllowed {
            node_id: peer_a(),
            status: FriendStatus::Allowed,
        }
    );
}

#[tokio::test]
async fn new_admin_edges_use_the_peer_key_record_id() {
    let h = harness().await;
    let handler = admin(&h);
    let key = PeerKey::parse(&format!("ed25519-v1:{}", peer_a())).unwrap();
    let expected_id = crate::identity::peer_key_friend_record_id(&key).unwrap();
    for request in [
        LychgateAdminRequest::FriendAllow { node_id: peer_a() },
        LychgateAdminRequest::FriendBlock { node_id: peer_a() },
    ] {
        let _ = h.friends.remove_edge(&expected_id).await;
        handler.handle(&admin_caller(), request, 100).await;
        let edge = h.friends.get_edge(&peer_a()).await.unwrap().unwrap();
        assert_eq!(edge.record_id, expected_id);
        assert_eq!(edge.peer_key, Some(key.clone()));
        assert_eq!(
            edge.peer_key_status,
            crate::identity::PeerKeyStatus::Resolved
        );
    }
}

#[tokio::test]
async fn admin_edges_reject_a_node_id_that_is_not_a_key() {
    let h = harness().await;
    let handler = admin(&h);
    for request in [
        LychgateAdminRequest::FriendAllow {
            node_id: "peer-a".to_string(),
        },
        LychgateAdminRequest::FriendBlock {
            node_id: "peer-a".to_string(),
        },
    ] {
        let response = handler.handle(&admin_caller(), request, 100).await;
        assert!(matches!(response, LychgateAdminResponse::Error { .. }));
    }
    assert!(h.friends.get_edge("peer-a").await.unwrap().is_none());
}

#[tokio::test]
async fn friend_allow_does_not_demote_an_accepted_friend() {
    let h = harness().await;
    h.friends
        .upsert_edge(FriendEdge::new(
            "peer-a".to_string(),
            None,
            Some(IrohNodeId {
                transport: IrohTransport::Iroh,
                node_id: "peer-a".to_string(),
            }),
            FriendStatus::Accepted,
            FriendDirection::Inbound,
            1,
        ))
        .await
        .unwrap();
    let handler = admin(&h);

    let response = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::FriendAllow {
                node_id: "peer-a".to_string(),
            },
            100,
        )
        .await;

    assert_eq!(
        response,
        LychgateAdminResponse::FriendAllowed {
            node_id: "peer-a".to_string(),
            status: FriendStatus::Accepted,
        }
    );
}

#[tokio::test]
async fn friend_list_enriches_with_profile_and_admin_status() {
    let h = harness().await;
    let handler = admin(&h);
    handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::FriendAllow { node_id: peer_a() },
            100,
        )
        .await;
    h.peers
        .upsert_profile(PeerProfile {
            node_id: peer_a(),
            display_name: Some("alice".to_string()),
            alias: None,
            bio: Some("hi".to_string()),
            avatar_blake3: None,
            accent_color: None,
            ext: None,
            is_self: false,
            is_hub: false,
            first_seen: 100,
            last_seen: 100,
        })
        .await
        .unwrap();
    handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::PromoteAdmin { node_id: peer_a() },
            100,
        )
        .await;

    let response = handler
        .handle(&admin_caller(), LychgateAdminRequest::FriendList, 100)
        .await;
    let LychgateAdminResponse::FriendList { friends } = response else {
        panic!("expected FriendList");
    };
    assert_eq!(friends.len(), 1);
    assert_eq!(friends[0].node_id, peer_a());
    assert_eq!(friends[0].display_name.as_deref(), Some("alice"));
    assert!(friends[0].is_admin);
}

#[tokio::test]
async fn friend_remove_deletes_the_edge_and_fires_access_changed() {
    let h = harness().await;
    let handler = admin(&h);
    handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::FriendAllow { node_id: peer_a() },
            100,
        )
        .await;
    // register a device for peer-a so on_access_changed has something
    // to resolve and fire against.
    let identity = Identity {
        id: Uuid::new_v4(),
        username: None,
        created_at: 100,
        metadata: None,
        deleted_at: None,
    };
    h.identities
        .upsert_identity(identity.clone())
        .await
        .unwrap();
    h.identities
        .add_device(DeviceNode {
            identity_id: identity.id,
            node_id: peer_a(),
            instance_name: None,
            created_at: 100,
            last_seen_at: 100,
            deleted_at: None,
        })
        .await
        .unwrap();
    let token = tokio_util::sync::CancellationToken::new();
    h.access_changed
        .register(AccessChangeSubject::Identity(identity.id), token.clone())
        .await;

    let response = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::FriendRemove { node_id: peer_a() },
            100,
        )
        .await;

    assert_eq!(
        response,
        LychgateAdminResponse::FriendRemoved { node_id: peer_a() }
    );
    assert!(h.friends.get_edge(&peer_a()).await.unwrap().is_none());
    assert!(token.is_cancelled());
}

#[tokio::test]
async fn friend_block_sets_blocked_status() {
    let h = harness().await;
    let handler = admin(&h);
    let response = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::FriendBlock { node_id: peer_a() },
            100,
        )
        .await;
    assert_eq!(
        response,
        LychgateAdminResponse::FriendBlocked { node_id: peer_a() }
    );
    let edge = h.friends.get_edge(&peer_a()).await.unwrap().unwrap();
    assert_eq!(edge.status, FriendStatus::Blocked);
}

#[tokio::test]
async fn promote_then_demote_admin_round_trips() {
    let h = harness().await;
    let handler = admin(&h);

    let promoted = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::PromoteAdmin {
                node_id: "peer-a".to_string(),
            },
            100,
        )
        .await;
    assert_eq!(
        promoted,
        LychgateAdminResponse::AdminChanged {
            node_id: "peer-a".to_string(),
            is_admin: true,
        }
    );
    assert!(handler.is_admin_node("peer-a", 100).await);

    let demoted = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::DemoteAdmin {
                node_id: "peer-a".to_string(),
            },
            101,
        )
        .await;
    assert_eq!(
        demoted,
        LychgateAdminResponse::AdminChanged {
            node_id: "peer-a".to_string(),
            is_admin: false,
        }
    );
    assert!(!handler.is_admin_node("peer-a", 101).await);
}

#[tokio::test]
async fn demote_admin_for_a_never_seen_node_is_a_no_op_success() {
    let h = harness().await;
    let handler = admin(&h);
    let response = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::DemoteAdmin {
                node_id: "never-seen".to_string(),
            },
            100,
        )
        .await;
    assert_eq!(
        response,
        LychgateAdminResponse::AdminChanged {
            node_id: "never-seen".to_string(),
            is_admin: false,
        }
    );
}

#[tokio::test]
async fn demote_admin_fires_access_changed() {
    let h = harness().await;
    let handler = admin(&h);
    handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::PromoteAdmin {
                node_id: "peer-a".to_string(),
            },
            100,
        )
        .await;
    let device = h
        .identities
        .resolve_device("peer-a")
        .await
        .unwrap()
        .unwrap();
    let token = tokio_util::sync::CancellationToken::new();
    h.access_changed
        .register(
            AccessChangeSubject::Identity(device.identity_id),
            token.clone(),
        )
        .await;

    handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::DemoteAdmin {
                node_id: "peer-a".to_string(),
            },
            101,
        )
        .await;

    assert!(token.is_cancelled());
}

#[tokio::test]
async fn get_profile_on_a_fresh_peer_returns_all_none() {
    let h = harness().await;
    let handler = admin(&h);
    let response = handler
        .handle(&admin_caller(), LychgateAdminRequest::GetProfile, 100)
        .await;
    assert_eq!(
        response,
        LychgateAdminResponse::Profile {
            display_name: None,
            bio: None,
            accent_color: None,
        }
    );
}

#[tokio::test]
async fn set_profile_then_get_profile_round_trips() {
    let h = harness().await;
    let handler = admin(&h);

    let set = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::SetProfile {
                display_name: Some("hub".to_string()),
                bio: Some("a friendly hub".to_string()),
                accent_color: Some(0x00ff00),
            },
            100,
        )
        .await;
    assert_eq!(
        set,
        LychgateAdminResponse::Profile {
            display_name: Some("hub".to_string()),
            bio: Some("a friendly hub".to_string()),
            accent_color: Some(0x00ff00),
        }
    );

    let get = handler
        .handle(&admin_caller(), LychgateAdminRequest::GetProfile, 200)
        .await;
    assert_eq!(get, set);
}

#[tokio::test]
async fn set_profile_partial_update_leaves_other_fields_alone() {
    let h = harness().await;
    let handler = admin(&h);
    handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::SetProfile {
                display_name: Some("hub".to_string()),
                bio: Some("original bio".to_string()),
                accent_color: None,
            },
            100,
        )
        .await;

    let response = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::SetProfile {
                display_name: None,
                bio: Some("updated bio".to_string()),
                accent_color: None,
            },
            200,
        )
        .await;

    assert_eq!(
        response,
        LychgateAdminResponse::Profile {
            display_name: Some("hub".to_string()),
            bio: Some("updated bio".to_string()),
            accent_color: None,
        }
    );
}

#[tokio::test]
async fn set_profile_rejects_an_empty_display_name() {
    let h = harness().await;
    let handler = admin(&h);
    let response = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::SetProfile {
                display_name: Some("   ".to_string()),
                bio: None,
                accent_color: None,
            },
            100,
        )
        .await;
    assert!(matches!(response, LychgateAdminResponse::Error { .. }));
}

#[tokio::test]
async fn set_profile_rejects_an_oversized_bio() {
    let h = harness().await;
    let handler = admin(&h);
    let response = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::SetProfile {
                display_name: None,
                bio: Some("x".repeat(513)),
                accent_color: None,
            },
            100,
        )
        .await;
    assert!(matches!(response, LychgateAdminResponse::Error { .. }));
}

#[tokio::test]
async fn empty_node_id_is_rejected_for_friend_ops() {
    let h = harness().await;
    let handler = admin(&h);
    let response = handler
        .handle(
            &admin_caller(),
            LychgateAdminRequest::FriendAllow {
                node_id: "   ".to_string(),
            },
            100,
        )
        .await;
    assert!(matches!(response, LychgateAdminResponse::Error { .. }));
}
