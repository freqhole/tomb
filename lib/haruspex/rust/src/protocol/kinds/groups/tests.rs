use serde_json::json;

use super::*;
use crate::identity::signing::Ed25519Signer;
use crate::protocol::{
    decode_with_registry, encode_with_registry, read_message_with_registry,
    write_message_with_registry, RegisteredMessage, UnsupportedReason,
};

fn frame(kind: &str, fields: Value) -> Value {
    let signature = Ed25519Signer::from_seed(&[5; 32]).sign(b"group-wire test");
    let mut frame = json!({
        "type": format!("haruspex:group-{kind}"),
        "v": 1,
        "group_id": "group-1",
        "signature": signature,
    });
    frame
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    frame
}

fn invite() -> Value {
    frame(
        "invite",
        json!({"invite_id": "invite-1", "card": {"name": "the group"}}),
    )
}

#[tokio::test]
async fn all_group_variants_round_trip_through_the_framed_registry() {
    let card = json!({
        "name": "\u{1d11e}".repeat(64),
        "description": "x".repeat(500),
        "accent": -9_007_199_254_740_991i64,
    });
    for raw in [
        invite(),
        frame(
            "invite",
            json!({
                "invite_id": "x".repeat(128),
                "card": card,
                "expires_at": 9_007_199_254_740_991i64,
            }),
        ),
        frame(
            "reply",
            json!({"answer": "accept", "invite_id": "invite-1"}),
        ),
        frame(
            "reply",
            json!({"answer": "decline", "invite_id": "invite-1"}),
        ),
        frame("reply", json!({"answer": "leave"})),
        frame("notice", json!({"notice": {"kind": "removed"}})),
        frame("notice", json!({"notice": {"kind": "deleted"}})),
        frame(
            "notice",
            json!({"notice": {"kind": "updated", "card": card}}),
        ),
    ] {
        let decoded = decode_with_registry(raw.clone(), GROUP_KINDS).unwrap();
        assert!(matches!(decoded, RegisteredMessage::Registered(_)));
        let (mut writer, mut reader) = tokio::io::duplex(4096);
        write_message_with_registry(&mut writer, &decoded, GROUP_KINDS)
            .await
            .unwrap();
        let replay = read_message_with_registry(&mut reader, GROUP_KINDS)
            .await
            .unwrap();
        assert_eq!(replay, decoded);
        assert_eq!(encode_with_registry(&replay, GROUP_KINDS).unwrap(), raw);
    }
}

#[test]
fn groups_are_opt_in_v1_kinds() {
    assert!(matches!(
        decode_with_registry::<GroupMessage>(invite(), &[]).unwrap(),
        RegisteredMessage::AppExtension { .. }
    ));
    let mut future = invite();
    future["v"] = json!(2);
    assert!(matches!(
        decode_with_registry(future, GROUP_KINDS).unwrap(),
        RegisteredMessage::Unsupported(message)
            if matches!(message.reason, UnsupportedReason::Version { v: 2 })
    ));
    let mut old = invite();
    old["v"] = json!(0);
    assert!(decode_with_registry(old, GROUP_KINDS).is_err());
    let mut no_version = invite();
    no_version.as_object_mut().unwrap().remove("v");
    assert!(decode_with_registry(no_version, GROUP_KINDS).is_err());
}

#[test]
fn group_reply_requires_invite_id_for_accept_or_decline() {
    for raw in [
        frame("reply", json!({"answer": "accept"})),
        frame("reply", json!({"answer": "decline"})),
        frame("reply", json!({"answer": "accept", "invite_id": ""})),
        frame("reply", json!({"answer": "leave", "invite_id": null})),
        frame("reply", json!({"answer": "maybe", "invite_id": "invite-1"})),
    ] {
        assert!(
            decode_with_registry(raw.clone(), GROUP_KINDS).is_err(),
            "{raw}"
        );
    }
}

#[test]
fn signed_group_shapes_reject_extra_fields_and_null_options() {
    let mut unsigned = invite();
    unsigned.as_object_mut().unwrap().remove("signature");
    let mut extra_signature_field = invite();
    extra_signature_field["signature"]["by"] = json!("peer-1");
    for raw in [
        unsigned,
        extra_signature_field,
        frame(
            "invite",
            json!({"invite_id": "invite-1", "card": {"name": "group", "owner": "a"}}),
        ),
        frame(
            "invite",
            json!({"invite_id": "invite-1", "card": {"name": "group", "accent": null}}),
        ),
        frame(
            "invite",
            json!({"invite_id": "invite-1", "card": {"name": "group"}, "expires_at": null}),
        ),
        frame(
            "notice",
            json!({"notice": {"kind": "removed"}, "member_list": []}),
        ),
        frame(
            "notice",
            json!({"notice": {"kind": "deleted", "card": {"name": "the group"}}}),
        ),
        frame("notice", json!({"notice": {"kind": "updated"}})),
    ] {
        assert!(
            decode_with_registry(raw.clone(), GROUP_KINDS).is_err(),
            "{raw}"
        );
    }
}

#[test]
fn group_bounds_apply_at_the_wire_boundary() {
    for (field, invalid_values) in [
        ("group_id", vec![json!(""), json!("x".repeat(129))]),
        ("invite_id", vec![json!(""), json!("x".repeat(129))]),
        (
            "expires_at",
            vec![json!(-1), json!(1.5), json!(9_007_199_254_740_992u64)],
        ),
        (
            "card",
            vec![
                json!({"name": ""}),
                json!({"name": "\u{1d11e}".repeat(65)}),
                json!({"name": "group", "description": "x".repeat(501)}),
                json!({"name": "group", "description": "\n".repeat(8)}),
                json!({"name": "group", "accent": 9_007_199_254_740_992u64}),
            ],
        ),
    ] {
        for invalid in invalid_values {
            let mut raw = invite();
            raw[field] = invalid;
            assert!(
                decode_with_registry(raw.clone(), GROUP_KINDS).is_err(),
                "{raw}"
            );
        }
    }
    let RegisteredMessage::Registered(GroupMessage::Invite(mut decoded)) =
        decode_with_registry(invite(), GROUP_KINDS).unwrap()
    else {
        panic!("expected a group invite");
    };
    decoded.card.name.clear();
    let invalid = RegisteredMessage::Registered(GroupMessage::Invite(decoded));
    assert!(encode_with_registry(&invalid, GROUP_KINDS).is_err());
}
