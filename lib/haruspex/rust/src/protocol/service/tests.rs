use super::super::messages::BrowseCapability;
use super::super::messages::{CoreMessage, UnsupportedMessage, HEARTBEAT_TIMEOUT_MS};
use super::*;
use crate::acl::caller::Caller;
use crate::acl::Role;
use crate::version::Semver;

fn caller(node_id: &str) -> Caller {
    Caller::new(node_id, Role::Viewer)
}

#[tokio::test]
async fn profile_request_with_no_local_profile_gets_no_reply() {
    let (service, _events) = FriendzService::new("local-node", "me");
    let response = service
        .dispatch(
            &caller("node-a"),
            FriendzMessage::Core(CoreMessage::ProfileRequest { v: 1 }),
        )
        .await;
    assert_eq!(response, FriendzResponse::None);
}

#[tokio::test]
async fn profile_request_with_local_profile_gets_profile_response() {
    let (service, _events) = FriendzService::new("local-node", "me");
    service
        .set_local_profile(LocalProfile {
            username: "me".to_string(),
            bio: "hi".to_string(),
            avatar_data_url: String::new(),
            accent_color: None,
            profile_doc_id: Some("doc-1".to_string()),
            profile_updated_at: Some("2026-07-07T00:00:00Z".to_string()),
            is_hub: None,
        })
        .await;

    let response = service
        .dispatch(
            &caller("node-a"),
            FriendzMessage::Core(CoreMessage::ProfileRequest { v: 1 }),
        )
        .await;

    match response {
        FriendzResponse::Message(FriendzMessage::Core(CoreMessage::ProfileResponse {
            username,
            profile_doc_id,
            ext,
            ..
        })) => {
            assert_eq!(username, "me");
            assert_eq!(profile_doc_id, Some("doc-1".to_string()));
            assert!(ext.is_none());
        }
        other => panic!("expected ProfileResponse, got {other:?}"),
    }
}

#[tokio::test]
async fn heartbeat_first_seen_replies_and_emits_peer_online() {
    let (service, mut events) = FriendzService::new("local-node", "me");
    let response = service
        .dispatch(
            &caller("node-a"),
            FriendzMessage::Core(CoreMessage::Heartbeat {
                v: 1,
                node_id: "node-a".to_string(),
                username: "alice".to_string(),
                app_payload: None,
            }),
        )
        .await;

    assert!(matches!(
        response,
        FriendzResponse::Message(FriendzMessage::Core(CoreMessage::Heartbeat { .. }))
    ));
    assert!(service.is_online("node-a").await);

    let mut saw_online = false;
    let mut saw_message = false;
    while let Ok(event) = events.try_recv() {
        match event {
            FriendzEvent::PeerOnline { node_id, .. } => {
                assert_eq!(node_id, "node-a");
                saw_online = true;
            }
            FriendzEvent::MessageReceived { from_node_id, .. } => {
                assert_eq!(from_node_id, "node-a");
                saw_message = true;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert!(saw_online);
    assert!(saw_message);
}

#[tokio::test]
async fn heartbeat_already_online_gets_no_reply() {
    let (service, _events) = FriendzService::new("local-node", "me");
    let hb = || {
        FriendzMessage::Core(CoreMessage::Heartbeat {
            v: 1,
            node_id: "node-a".to_string(),
            username: "alice".to_string(),
            app_payload: None,
        })
    };
    let _ = service.dispatch(&caller("node-a"), hb()).await;
    let second = service.dispatch(&caller("node-a"), hb()).await;
    assert_eq!(second, FriendzResponse::None);
}

#[tokio::test]
async fn offline_announcement_removes_presence_and_emits_peer_offline() {
    let (service, mut events) = FriendzService::new("local-node", "me");
    let _ = service
        .dispatch(
            &caller("node-a"),
            FriendzMessage::Core(CoreMessage::Heartbeat {
                v: 1,
                node_id: "node-a".to_string(),
                username: "alice".to_string(),
                app_payload: None,
            }),
        )
        .await;
    assert!(service.is_online("node-a").await);

    let response = service
        .dispatch(
            &caller("node-a"),
            FriendzMessage::Core(CoreMessage::OfflineAnnouncement {
                v: 1,
                node_id: "node-a".to_string(),
            }),
        )
        .await;
    assert_eq!(response, FriendzResponse::None);
    assert!(!service.is_online("node-a").await);

    let mut saw_offline = false;
    while let Ok(event) = events.try_recv() {
        if let FriendzEvent::PeerOffline { node_id } = event {
            assert_eq!(node_id, "node-a");
            saw_offline = true;
        }
    }
    assert!(saw_offline);
}

#[tokio::test]
async fn presence_tracks_the_caller_not_the_message_body() {
    let (service, _events) = FriendzService::new("local-node", "me");
    let _ = service
        .dispatch(
            &caller("real-node"),
            FriendzMessage::Core(CoreMessage::Heartbeat {
                v: 1,
                node_id: "claimed-node".to_string(),
                username: "alice".to_string(),
                app_payload: None,
            }),
        )
        .await;

    assert!(service.is_online("real-node").await);
    assert!(!service.is_online("claimed-node").await);
}

#[tokio::test]
async fn friend_request_gets_no_auto_reply_but_is_emitted_as_an_event() {
    let (service, mut events) = FriendzService::new("local-node", "me");
    let response = service
        .dispatch(
            &caller("node-a"),
            FriendzMessage::Core(CoreMessage::FriendRequest {
                v: 1,
                from_node_id: "node-a".to_string(),
                from_username: "alice".to_string(),
                bio: None,
                avatar_data_url: None,
                accent_color: None,
                is_hub: None,
                ext: None,
                request_id: None,
                sent_at: None,
                expires_at: None,
                message: None,
                apps: None,
                tickets: None,
                signature: None,
                authority: None,
            }),
        )
        .await;
    assert_eq!(response, FriendzResponse::None);

    let event = events.try_recv().expect("event should have been emitted");
    assert!(matches!(event, FriendzEvent::MessageReceived { .. }));
}

#[tokio::test]
async fn hello_with_no_capabilities_configured_gets_no_reply() {
    let (service, _events) = FriendzService::new("local-node", "me");
    let response = service
        .dispatch(
            &caller("node-a"),
            FriendzMessage::Core(CoreMessage::Hello {
                v: 1,
                node_id: "node-a".to_string(),
                username: None,
                avatar_blob_id: None,
                capabilities: Capabilities::new(BrowseCapability::Public),
            }),
        )
        .await;
    assert_eq!(response, FriendzResponse::None);
}

#[tokio::test]
async fn hello_with_capabilities_configured_gets_hello_ok() {
    let (service, _events) = FriendzService::new("local-node", "me");
    service
        .set_local_capabilities(Capabilities::new(BrowseCapability::Knock))
        .await;

    let response = service
        .dispatch(
            &caller("node-a"),
            FriendzMessage::Core(CoreMessage::Hello {
                v: 1,
                node_id: "node-a".to_string(),
                username: Some("alice".to_string()),
                avatar_blob_id: None,
                capabilities: Capabilities::new(BrowseCapability::Public),
            }),
        )
        .await;

    match response {
        FriendzResponse::Message(FriendzMessage::Core(CoreMessage::HelloOk {
            node_id,
            capabilities,
            ..
        })) => {
            assert_eq!(node_id, "local-node");
            assert_eq!(capabilities.browse, BrowseCapability::Knock);
        }
        other => panic!("expected HelloOk, got {other:?}"),
    }
}

#[tokio::test]
async fn sweep_timeouts_is_a_noop_before_the_timeout_elapses() {
    let (service, _events) = FriendzService::new("local-node", "me");
    let _ = service
        .dispatch(
            &caller("node-a"),
            FriendzMessage::Core(CoreMessage::Heartbeat {
                v: 1,
                node_id: "node-a".to_string(),
                username: "alice".to_string(),
                app_payload: None,
            }),
        )
        .await;

    let timed_out = service.sweep_timeouts().await;
    assert!(timed_out.is_empty());
    assert!(service.is_online("node-a").await);
}

#[tokio::test]
async fn unsupported_requests_reply_and_notifications_do_not() {
    let (service, mut events) = FriendzService::new("local-node", "me");
    let request = UnsupportedMessage::new(
        "future-request",
        UnsupportedReason::UnknownType,
        serde_json::json!({"type":"future-request"}),
    );
    let response = service
        .dispatch(&caller("node-a"), FriendzMessage::Unsupported(request))
        .await;
    assert!(
        matches!(response, FriendzResponse::Message(FriendzMessage::Core(CoreMessage::Error { code, message, .. }))
        if code == "unsupported" && message == "unknown friendz message type \"future-request\"")
    );

    let notification = UnsupportedMessage::new(
        "future",
        UnsupportedReason::Version { v: 2 },
        serde_json::json!({"type":"future","v":2}),
    );
    assert_eq!(
        service
            .dispatch(&caller("node-a"), FriendzMessage::Unsupported(notification))
            .await,
        FriendzResponse::None
    );
    assert_eq!(service.unsupported_count(), 2);
    assert_eq!(service.unsupported_seen.lock().await.len(), 2);
    let received: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
    assert_eq!(received.len(), 2);
    assert!(received
        .iter()
        .all(|event| matches!(event, FriendzEvent::Unsupported { .. })));
}

#[tokio::test]
async fn hello_negotiates_features_and_offline_clears_them() {
    let (service, _events) = FriendzService::new("local-node", "me");
    service
        .set_local_capabilities(
            Capabilities::new(BrowseCapability::Knock)
                .with_feature("relay", 3)
                .with_feature("local-only", 1),
        )
        .await;
    let message = FriendzMessage::Core(CoreMessage::Hello {
        v: 1,
        node_id: "node-a".into(),
        username: None,
        avatar_blob_id: None,
        capabilities: Capabilities::new(BrowseCapability::Public)
            .with_feature("relay", 2)
            .with_feature("remote-only", 1),
    });
    service.dispatch(&caller("node-a"), message).await;
    let agreed = service.agreed_features("node-a").await.unwrap();
    assert_eq!(agreed.supports("relay"), Some(2));
    assert_eq!(agreed.supports("local-only"), None);
    assert_eq!(agreed.supports("remote-only"), None);

    service
        .dispatch(
            &caller("node-a"),
            FriendzMessage::Core(CoreMessage::OfflineAnnouncement {
                v: 1,
                node_id: "node-a".into(),
            }),
        )
        .await;
    assert!(service.agreed_features("node-a").await.is_none());
}

#[tokio::test]
async fn hello_records_the_peer_agent_and_replies_with_the_local_one() {
    let (service, _events) = FriendzService::new("local-node", "me");
    let local = AgentInfo::new("freqhole:local", Semver::parse("2.0.0").unwrap()).unwrap();
    service
        .set_local_capabilities(
            Capabilities::new(BrowseCapability::Knock).with_agent(local.clone()),
        )
        .await;
    let peer = AgentInfo::new("skein", Semver::parse("1.2.3").unwrap()).unwrap();
    let hello = |capabilities| {
        FriendzMessage::Core(CoreMessage::Hello {
            v: 1,
            node_id: "node-a".into(),
            username: None,
            avatar_blob_id: None,
            capabilities,
        })
    };
    let reply = service
        .dispatch(
            &caller("node-a"),
            hello(Capabilities::new(BrowseCapability::Public).with_agent(peer.clone())),
        )
        .await;
    let FriendzResponse::Message(FriendzMessage::Core(CoreMessage::HelloOk {
        capabilities, ..
    })) = reply
    else {
        panic!("expected hello-ok");
    };
    assert_eq!(capabilities.agent, Some(local));
    assert_eq!(service.peer_agent("node-a").await, Some(peer));

    service
        .dispatch(
            &caller("node-a"),
            hello(Capabilities::new(BrowseCapability::Public)),
        )
        .await;
    assert_eq!(service.peer_agent("node-a").await, None);
}

#[tokio::test]
async fn timeout_sweep_clears_agreed_features() {
    let (service, _events) = FriendzService::new("local-node", "me");
    service
        .peer_features
        .lock()
        .await
        .insert("node-a".into(), Agreed::none());
    service.presence.lock().await.last_seen.insert(
        "node-a".into(),
        Instant::now() - std::time::Duration::from_millis(HEARTBEAT_TIMEOUT_MS + 1),
    );
    assert_eq!(service.sweep_timeouts().await, vec!["node-a"]);
    assert!(service.agreed_features("node-a").await.is_none());
}
