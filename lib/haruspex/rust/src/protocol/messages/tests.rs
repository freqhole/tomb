use super::*;

#[test]
fn shared_wire_value_parity() {
    let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../../fixtures/protocol/schema-parity/wire-values.json"
    ))
    .unwrap();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let parsed = serde_json::from_value::<FriendzMessage>(case["input"].clone());
        if case["rust"].is_null() {
            assert!(parsed.is_err(), "{name}: expected an error, got {parsed:?}");
            continue;
        }
        let message = parsed.unwrap_or_else(|error| panic!("{name}: {error}"));
        assert!(
            matches!(&message, FriendzMessage::Core(_)),
            "{name}: expected a core message"
        );
        assert_eq!(
            serde_json::to_value(message).unwrap(),
            case["rust"],
            "{name}"
        );
    }
}

#[test]
fn profile_wire_extension_limits_apply_to_every_profile_body() {
    let limits: serde_json::Value = serde_json::from_str(include_str!(
        "../../../fixtures/protocol/schema-parity/ext-limits.json"
    ))
    .unwrap();
    let mut nested = serde_json::json!("leaf");
    for _ in 0..limits["nestedDepth"].as_u64().unwrap() {
        nested = serde_json::json!([nested]);
    }
    let invalid = [
        serde_json::json!({"future": "x".repeat(limits["oversizedStringLength"].as_u64().unwrap() as usize)}),
        serde_json::json!({"future": nested}),
        serde_json::json!({"future": limits["unsafeInteger"]}),
    ];
    let bodies = [
        serde_json::json!({"type": "profile-response", "username": "a", "bio": "", "avatarDataUrl": ""}),
        serde_json::json!({"type": "friend-request", "fromNodeId": "a", "fromUsername": "a"}),
        serde_json::json!({"type": "friend-accept", "fromNodeId": "a", "fromUsername": "a"}),
        serde_json::json!({"type": "identity-update", "nodeId": "a"}),
        serde_json::json!({"type": "invite-request", "op": "redeem", "requestId": "r", "resourceId": "wall", "code": "example-code-1234"}),
        serde_json::json!({"type": "knock-request", "knockId": "k", "nodeId": "a", "message": "", "scope": {"kind": "browse"}}),
    ];
    for body in bodies {
        for ext in &invalid {
            let mut input = body.clone();
            input["ext"] = ext.clone();
            assert!(serde_json::from_value::<FriendzMessage>(input).is_err());
        }
    }
}

#[test]
fn request_profile_encoding_budget() {
    use crate::{
        devices::{create_add_key, create_genesis, create_remove_key, NewDevice},
        identity::Ed25519Signer,
        social::{ContactProfile, UnixMillis, MAX_UNIX_MILLIS, REQUEST_PROFILE_KEY},
    };
    let signer = Ed25519Signer::from_seed(&[41; 32]);
    let sibling = Ed25519Signer::from_seed(&[42; 32]);
    let genesis = create_genesis(&signer).unwrap();
    let add = create_add_key(
        signer.key(),
        &signer,
        NewDevice::Signer(&sibling),
        vec![genesis.id.clone()],
        UnixMillis::new(1).unwrap(),
        None,
    )
    .unwrap();
    let remove = create_remove_key(
        signer.key(),
        &signer,
        sibling.key(),
        vec![add.id.clone()],
        UnixMillis::new(2).unwrap(),
    )
    .unwrap();
    let card = ContactProfile {
        name: "𝄞".repeat(64),
        bio: Some("𝄞".repeat(2_000)),
        avatar: Some(format!("blake3:{}", "ab".repeat(32))),
        accent: Some(-MAX_UNIX_MILLIS),
    }
    .for_request()
    .unwrap();
    let mut ext = Ext::new();
    ext.set_typed(REQUEST_PROFILE_KEY, &card).unwrap();
    let mut redeem = CoreMessage::InviteRequest {
        v: 1,
        request_id: "r".into(),
        op: InviteOp::Redeem,
        resource_id: "wall".into(),
        code: "a".repeat(128),
        authority: Some(vec![genesis.clone()]),
        ext: Some(ext.clone()),
    };
    let mut knock = CoreMessage::KnockRequest {
        v: 1,
        knock_id: "k".repeat(36),
        node_id: signer.key().canonical_text().unwrap(),
        username: None,
        message: "may i join?".into(),
        scope: WireKnockScope::Resource {
            resource_id: "wall".into(),
            requested_role: Some(Role::Member),
        },
        app: Some("wall".into()),
        authority: Some(vec![genesis.clone()]),
        ext: Some(ext),
    };
    let encoded = |message: CoreMessage| {
        let message = FriendzMessage::Core(message);
        let bytes = serde_json::to_vec(&message).unwrap();
        let profile = &serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()["ext"]
            [REQUEST_PROFILE_KEY];
        assert_eq!(ContactProfile::from_request(profile).as_ref(), Some(&card));
        assert_eq!(
            serde_json::from_slice::<FriendzMessage>(&bytes).unwrap(),
            message
        );
        bytes.len()
    };
    let card_bytes = serde_json::to_vec(&card).unwrap().len();
    let redeem_bytes = encoded(redeem.clone());
    let knock_bytes = encoded(knock.clone());
    let proof = Some(vec![genesis, add, remove]);
    let proof_bytes = serde_json::to_vec(&proof).unwrap().len();
    if let CoreMessage::InviteRequest { authority, .. } = &mut redeem {
        authority.clone_from(&proof);
    }
    if let CoreMessage::KnockRequest {
        authority, message, ..
    } = &mut knock
    {
        *authority = proof;
        // null escapes to six bytes per code point, the largest compact JSON expansion.
        *message = "\0".repeat(1_000);
    }
    let (long_redeem, long_knock) = (encoded(redeem), encoded(knock));
    println!(
        "compact JSON bytes: card={card_bytes}, genesis redeem={redeem_bytes}, genesis short knock={knock_bytes}, genesis/add/remove proof={proof_bytes}, genesis/add/remove redeem={long_redeem}, genesis/add/remove full escaped knock={long_knock}"
    );
}

fn v(msg: &serde_json::Value) -> &serde_json::Value {
    msg.get("v").expect("v field must be present")
}

#[test]
fn profile_request_round_trips_with_v() {
    let msg = FriendzMessage::Core(CoreMessage::ProfileRequest { v: 1 });
    let json = serde_json::to_string(&msg).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed["type"], "profile-request");
    assert_eq!(v(&parsed), 1);

    let back: FriendzMessage = serde_json::from_str(&json).unwrap();
    assert_eq!(back, msg);
}

#[test]
fn profile_response_carries_the_two_bug_fix_fields() {
    let msg = FriendzMessage::Core(CoreMessage::ProfileResponse {
        v: 1,
        username: "alice".to_string(),
        bio: "hello".to_string(),
        avatar_data_url: "data:image/png;base64,abc".to_string(),
        accent_color: None,
        profile_doc_id: Some("doc-123".to_string()),
        profile_updated_at: Some("2026-07-07T00:00:00Z".to_string()),
        is_hub: None,
        ext: None,
        status: None,
    });
    let json = serde_json::to_string(&msg).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed["profileDocId"], "doc-123");
    assert_eq!(parsed["profileUpdatedAt"], "2026-07-07T00:00:00Z");

    let back: FriendzMessage = serde_json::from_str(&json).unwrap();
    assert_eq!(back, msg);
}

#[test]
fn profile_response_omits_absent_optionals() {
    let msg = FriendzMessage::Core(CoreMessage::ProfileResponse {
        v: 1,
        username: "alice".to_string(),
        bio: String::new(),
        avatar_data_url: String::new(),
        accent_color: None,
        profile_doc_id: None,
        profile_updated_at: None,
        is_hub: None,
        ext: None,
        status: None,
    });
    let json = serde_json::to_string(&msg).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert!(parsed.get("accentColor").is_none());
    assert!(parsed.get("profileDocId").is_none());
    assert!(parsed.get("profileUpdatedAt").is_none());
}

#[test]
fn empty_vecs_are_omitted_everywhere_consistently() {
    let digest = FriendzMessage::Core(CoreMessage::GossipDigest {
        v: 1,
        pending_knocks: vec![],
        profiles: vec![],
        pending_friend_requests: vec![],
        friend_request_outcomes: vec![],
        app_payload: None,
    });
    let json = serde_json::to_string(&digest).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert!(parsed.get("pendingKnocks").is_none());
    assert!(parsed.get("profiles").is_none());
    assert!(parsed.get("pendingFriendRequests").is_none());
    assert!(parsed.get("friendRequestOutcomes").is_none());

    let seek = FriendzMessage::Core(CoreMessage::BlobSeek {
        v: 1,
        needed: vec![],
    });
    let json = serde_json::to_string(&seek).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert!(parsed.get("needed").is_none());
}

#[test]
fn missing_v_defaults_to_one_on_deserialize() {
    let json = r#"{"type":"offline-announcement","nodeId":"node-abc"}"#;
    let msg: FriendzMessage = serde_json::from_str(json).unwrap();
    match msg {
        FriendzMessage::Core(CoreMessage::OfflineAnnouncement { v, node_id }) => {
            assert_eq!(v, 1);
            assert_eq!(node_id, "node-abc");
        }
        _ => panic!("expected OfflineAnnouncement"),
    }
}

#[test]
fn hello_capabilities_round_trip() {
    let msg = FriendzMessage::Core(CoreMessage::Hello {
        v: 1,
        node_id: "node-abc".to_string(),
        username: Some("alice".to_string()),
        avatar_blob_id: None,
        capabilities: Capabilities::new(BrowseCapability::Knock),
    });
    let json = serde_json::to_string(&msg).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed["type"], "hello");
    assert_eq!(parsed["capabilities"]["browse"], "knock");
    assert!(parsed.get("avatarBlobId").is_none());

    let back: FriendzMessage = serde_json::from_str(&json).unwrap();
    assert_eq!(back, msg);
}

#[test]
fn knock_request_resource_scope_round_trips() {
    let msg = FriendzMessage::Core(CoreMessage::KnockRequest {
        v: 1,
        knock_id: "knock-1".to_string(),
        node_id: "node-stranger".to_string(),
        username: Some("stranger".to_string()),
        message: "let me in".to_string(),
        scope: WireKnockScope::Resource {
            resource_id: "doc-1".to_string(),
            requested_role: Some(Role::Member),
        },
        app: None,
        authority: None,
        ext: None,
    });
    let json = serde_json::to_string(&msg).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed["type"], "knock-request");
    assert_eq!(parsed["scope"]["kind"], "resource");
    assert_eq!(parsed["scope"]["resourceId"], "doc-1");
    assert_eq!(parsed["scope"]["requestedRole"], "member");

    let back: FriendzMessage = serde_json::from_str(&json).unwrap();
    assert_eq!(back, msg);
}

#[test]
fn app_qualified_knock_request_and_outcome_round_trip() {
    let request = FriendzMessage::Core(CoreMessage::KnockRequest {
        v: 1,
        knock_id: "app-knock".to_string(),
        node_id: "requester".to_string(),
        username: None,
        message: "request access".to_string(),
        scope: WireKnockScope::Resource {
            resource_id: "wall".to_string(),
            requested_role: Some(Role::Viewer),
        },
        app: Some("wall".to_string()),
        authority: None,
        ext: None,
    });
    let encoded = serde_json::to_value(&request).unwrap();
    assert_eq!(encoded["app"], "wall");
    assert_eq!(
        serde_json::from_value::<FriendzMessage>(encoded).unwrap(),
        request
    );

    let outcome = FriendzMessage::Core(CoreMessage::KnockOutcome {
        v: 1,
        knock_id: Some("app-knock".to_string()),
        status: KnockStatus::Accepted,
        granted_role: None,
        granted_resource_ids: Vec::new(),
        by_node_id: None,
        app: Some("wall".to_string()),
    });
    let encoded = serde_json::to_value(&outcome).unwrap();
    assert_eq!(encoded["app"], "wall");
    assert_eq!(
        serde_json::from_value::<FriendzMessage>(encoded).unwrap(),
        outcome
    );
}

#[test]
fn acl_change_new_role_none_means_removed() {
    let msg = FriendzMessage::Core(CoreMessage::AclChange {
        v: 1,
        resource_id: "doc-1".to_string(),
        resource_title: Some("my doc".to_string()),
        target_node_id: "node-def".to_string(),
        new_role: None,
        changed_by: "node-abc".to_string(),
        changed_by_username: "alice".to_string(),
    });
    let json = serde_json::to_string(&msg).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert!(parsed.get("newRole").is_none());

    let back: FriendzMessage = serde_json::from_str(&json).unwrap();
    assert_eq!(back, msg);
}

#[test]
fn unknown_namespaced_type_becomes_app_extension() {
    let json = r#"{"v":1,"type":"skein:canvas-invite","inviteId":"inv-1","canvasDocId":"doc-1"}"#;
    let msg: FriendzMessage = serde_json::from_str(json).unwrap();
    match &msg {
        FriendzMessage::AppExtension {
            message_type,
            payload,
        } => {
            assert_eq!(message_type, "skein:canvas-invite");
            assert_eq!(payload["inviteId"], "inv-1");
        }
        _ => panic!("expected AppExtension"),
    }
    assert_eq!(msg.message_type(), "skein:canvas-invite");

    let back_json = serde_json::to_string(&msg).unwrap();
    let back_parsed: serde_json::Value = serde_json::from_str(&back_json).unwrap();
    assert_eq!(back_parsed["type"], "skein:canvas-invite");
    assert_eq!(back_parsed["inviteId"], "inv-1");
}

#[test]
fn unknown_non_namespaced_type_is_unsupported() {
    let json = r#"{"v":1,"type":"totally-unknown-type"}"#;
    let result: FriendzMessage = serde_json::from_str(json).unwrap();
    assert!(matches!(
        result,
        FriendzMessage::Unsupported(UnsupportedMessage {
            reason: UnsupportedReason::UnknownType,
            ..
        })
    ));
}

#[test]
fn core_types_have_one_maximum_version() {
    assert_eq!(CORE_MESSAGE_TYPES.len(), 21);
    assert_eq!(MAX_V, 1);
    let unique: std::collections::HashSet<_> = CORE_MESSAGE_TYPES.iter().collect();
    assert_eq!(unique.len(), 21);
}

#[test]
fn unsupported_message_serializes_raw_payload_unchanged() {
    let raw = serde_json::json!({"type":"future","v":2,"extra":true});
    let msg = FriendzMessage::Unsupported(UnsupportedMessage::new(
        "future",
        UnsupportedReason::UnknownType,
        raw.clone(),
    ));
    assert_eq!(serde_json::to_value(msg).unwrap(), raw);
}

#[test]
fn unknown_browse_values_are_knock_and_non_strings_error() {
    let parsed: BrowseCapability = serde_json::from_value(serde_json::json!("future")).unwrap();
    assert_eq!(parsed, BrowseCapability::Knock);
    assert!(serde_json::from_value::<BrowseCapability>(serde_json::json!(false)).is_err());
}

#[test]
fn invalid_versions_and_unknown_authorizing_values_are_handled() {
    for invalid in [
        serde_json::json!(-1),
        serde_json::json!(1.5),
        serde_json::json!("1"),
        serde_json::Value::Null,
    ] {
        let input = serde_json::json!({
            "type":"heartbeat","v":invalid,"nodeId":"node-a","username":"alice"
        });
        assert!(serde_json::from_value::<FriendzMessage>(input).is_err());
    }

    for (input, field) in [
        (
            serde_json::json!({"type":"knock-outcome","status":"future"}),
            "status",
        ),
        (
            serde_json::json!({"type":"knock-outcome","status":"accepted","grantedRole":"owner"}),
            "grantedRole",
        ),
        (
            serde_json::json!({"type":"acl-change","newRole":"superuser"}),
            "newRole",
        ),
        (
            serde_json::json!({"type":"knock-request","scope":{"kind":"teleport"}}),
            "scope.kind",
        ),
        (
            serde_json::json!({"type":"knock-request","scope":{"kind":"resource","requestedRole":"owner"}}),
            "scope.requestedRole",
        ),
    ] {
        let parsed: FriendzMessage = serde_json::from_value(input).unwrap();
        assert!(
            matches!(parsed, FriendzMessage::Unsupported(UnsupportedMessage {
                reason: UnsupportedReason::AuthorizingValue { field: ref actual }, ..
            }) if actual == field)
        );
    }
}

#[test]
fn digest_drops_only_entries_with_unknown_authorizing_values() {
    let mut object = serde_json::json!({
        "pendingKnocks": [
            {"scope":{"kind":"teleport"}},
            {"scope":{"kind":"resource","requestedRole":"owner"}},
            {"scope":{"kind":"browse"}},
            {"scope":{"kind":"resource","requestedRole":"member"}},
            {"scope":"bad"},
            1
        ]
    })
    .as_object()
    .unwrap()
    .clone();
    assert_eq!(drop_unsupported_digest_entries(&mut object), 2);
    assert_eq!(object["pendingKnocks"].as_array().unwrap().len(), 4);
}

#[test]
fn gossip_digest_friend_request_lists_round_trip() {
    let value = serde_json::json!({
        "type": "gossip-digest",
        "v": 1,
        "pendingFriendRequests": [{
            "fromNodeId": "alice",
            "fromUsername": "alice",
            "toNodeId": "bob",
            "requestedAt": "2026-07-01T00:00:00Z",
            "expiresAt": "2026-07-31T00:00:00Z"
        }],
        "friendRequestOutcomes": [{
            "fromNodeId": "carol",
            "resolverNodeId": "dave",
            "outcome": "accepted",
            "resolvedAt": "2026-07-02T00:00:00Z",
            "expiresAt": "2026-07-31T00:00:00Z"
        }]
    });
    let message: FriendzMessage = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(message).unwrap(), value);
}

#[test]
fn old_gossip_digest_shape_defaults_and_omits_relay_lists() {
    let value = serde_json::json!({
        "type": "gossip-digest",
        "v": 1,
        "pendingKnocks": [],
        "profiles": []
    });
    let message: FriendzMessage = serde_json::from_value(value).unwrap();
    let FriendzMessage::Core(CoreMessage::GossipDigest {
        pending_friend_requests,
        friend_request_outcomes,
        ..
    }) = &message
    else {
        panic!("expected GossipDigest");
    };
    assert!(pending_friend_requests.is_empty());
    assert!(friend_request_outcomes.is_empty());
    let serialized = serde_json::to_value(message).unwrap();
    assert!(serialized.get("pendingFriendRequests").is_none());
    assert!(serialized.get("friendRequestOutcomes").is_none());
}

#[test]
fn empty_friend_request_requested_at_round_trips() {
    let value = serde_json::json!({
        "type": "gossip-digest",
        "v": 1,
        "pendingFriendRequests": [{
            "fromNodeId": "alice",
            "fromUsername": "alice",
            "toNodeId": "bob",
            "requestedAt": "",
            "expiresAt": "2026-07-31T00:00:00Z"
        }]
    });
    let message: FriendzMessage = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(message).unwrap(), value);
}

#[test]
fn unknown_friend_request_outcome_is_dropped_without_losing_valid_entries() {
    let value = serde_json::json!({
        "type": "gossip-digest",
        "v": 1,
        "friendRequestOutcomes": [
            {
                "fromNodeId": "alice",
                "resolverNodeId": "bob",
                "outcome": "expired",
                "resolvedAt": "2026-07-02T00:00:00Z",
                "expiresAt": "2026-07-31T00:00:00Z"
            },
            {
                "fromNodeId": "carol",
                "resolverNodeId": "dave",
                "outcome": "rejected",
                "resolvedAt": "2026-07-02T00:00:00Z",
                "expiresAt": "2026-07-31T00:00:00Z"
            }
        ]
    });
    let message: FriendzMessage = serde_json::from_value(value).unwrap();
    let FriendzMessage::Core(CoreMessage::GossipDigest {
        friend_request_outcomes,
        ..
    }) = message
    else {
        panic!("expected GossipDigest");
    };
    assert_eq!(friend_request_outcomes.len(), 1);
    assert_eq!(
        friend_request_outcomes[0].outcome,
        FriendRequestOutcomeKind::Rejected
    );
    assert_eq!(friend_request_outcomes[0].from_node_id, "carol");
}

#[test]
fn digest_drops_unknown_outcomes_individually_and_keeps_order() {
    let mut object = serde_json::json!({
        "friendRequestOutcomes": [
            {"outcome": "expired"},
            {"outcome": "accepted"},
            {"outcome": "rejected"}
        ]
    })
    .as_object()
    .unwrap()
    .clone();
    assert_eq!(drop_unsupported_digest_entries(&mut object), 1);
    let outcomes = object["friendRequestOutcomes"].as_array().unwrap();
    assert_eq!(
        outcomes
            .iter()
            .map(|entry| entry["outcome"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["accepted", "rejected"]
    );
}

#[test]
fn digest_keeps_non_string_outcomes_for_strict_deserialization() {
    let input = serde_json::json!({
        "type": "gossip-digest",
        "v": 1,
        "friendRequestOutcomes": [{
            "fromNodeId": "alice",
            "resolverNodeId": "bob",
            "outcome": 5,
            "resolvedAt": "2026-07-02T00:00:00Z",
            "expiresAt": "2026-07-31T00:00:00Z"
        }]
    });
    let mut object = input.as_object().unwrap().clone();
    assert_eq!(drop_unsupported_digest_entries(&mut object), 0);
    assert_eq!(object["friendRequestOutcomes"][0]["outcome"], 5);
    assert!(serde_json::from_value::<FriendzMessage>(input).is_err());
}

#[test]
fn digest_counts_unknown_scopes_and_outcomes_together() {
    let mut object = serde_json::json!({
        "pendingKnocks": [
            {"scope": {"kind": "teleport"}},
            {"scope": {"kind": "browse"}}
        ],
        "friendRequestOutcomes": [
            {"outcome": "expired"},
            {"outcome": "rejected"}
        ]
    })
    .as_object()
    .unwrap()
    .clone();
    assert_eq!(drop_unsupported_digest_entries(&mut object), 2);
    assert_eq!(object["pendingKnocks"].as_array().unwrap().len(), 1);
    assert_eq!(object["friendRequestOutcomes"].as_array().unwrap().len(), 1);
}

#[test]
fn playlistz_prefixed_extension_also_works() {
    let json = r#"{"v":1,"type":"playlistz:list-playlists"}"#;
    let msg: FriendzMessage = serde_json::from_str(json).unwrap();
    assert_eq!(msg.message_type(), "playlistz:list-playlists");
}

#[test]
fn error_message_round_trips() {
    let msg = FriendzMessage::Core(CoreMessage::Error {
        v: 1,
        code: "not_found".to_string(),
        message: "resource not found".to_string(),
    });
    let json = serde_json::to_string(&msg).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed["type"], "error");
    assert_eq!(parsed["code"], "not_found");

    let back: FriendzMessage = serde_json::from_str(&json).unwrap();
    assert_eq!(back, msg);
}
